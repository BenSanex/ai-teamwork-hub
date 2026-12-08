// The supervisor's request handler for one public listener: Host/Origin gate, the remote
// listener's sign-in, own routes (/health, /admin*, /__workhub/*), then the proxy. main.ts builds
// one per listener; tests build the same ones over stub callbacks.
import * as http from "node:http";
import { ADMIN_JS, LOGIN_CSP, renderInjectJs, renderLoginPage, renderStatusPage } from "./assets.ts";
import {
	SESSION_COOKIE,
	clearedSessionCookie,
	parseCookies,
	secretMatches,
	sessionCookie,
	type LoginRateLimiter,
	type SessionStore,
} from "./auth.ts";
import { proxyRequest, publicRequestAllowed, type ProxyOptions } from "./proxy.ts";

const LOGIN_PATH = "/__workhub/login";
const LOGOUT_PATH = "/__workhub/logout";
const MAX_BODY_BYTES = 4096;

export interface AdminActions {
	/** Body of GET /admin/status. */
	status(): unknown;
	logs(n: number): string[];
	/** Restarts (or starts an idle host); returns the generation at the time of the call. */
	restart(force: boolean): number;
	/** Stops the host, then closes every listener and exits the process. */
	stop(force: boolean): Promise<void>;
	/** False if an upgrade is already running. */
	upgrade(): boolean;
}

export interface RemoteAuth {
	secret: string;
	sessions: SessionStore;
	limiter: LoginRateLimiter;
}

export interface FrontOptions {
	kind: "loopback" | "remote";
	/** Lower-case `host:port` values accepted in Host, and origins accepted in Origin. */
	allowedHosts: string[];
	allowedOrigins: string[];
	publicPort: number;
	canvasPort: number;
	chatPort: number;
	child: ProxyOptions["child"];
	admin: AdminActions;
	/** Required when kind is "remote". */
	auth?: RemoteAuth;
	adminToken: string;
	startedAt?: number;
	log: (text: string) => void;
}

function send(res: http.ServerResponse, status: number, body: string, contentType = "text/plain; charset=utf-8"): void {
	res.writeHead(status, { "Content-Type": contentType, "Content-Length": Buffer.byteLength(body) });
	res.end(body);
}

function sendJson(res: http.ServerResponse, status: number, value: unknown): void {
	send(res, status, JSON.stringify(value), "application/json; charset=utf-8");
}

function redirect(res: http.ServerResponse, location: string, extra: http.OutgoingHttpHeaders = {}): void {
	res.writeHead(303, { Location: location, "Content-Length": 0, ...extra });
	res.end();
}

/** Resolves null once the body exceeds `maxBytes`: the caller answers 413 and the request is destroyed after that response. */
function readBody(req: http.IncomingMessage, res: http.ServerResponse, maxBytes: number): Promise<string | null> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let size = 0;
		req.on("data", (c: Buffer) => {
			size += c.length;
			if (size > maxBytes) {
				chunks.length = 0;
				req.pause();
				req.removeAllListeners("data");
				res.once("finish", () => req.destroy());
				res.setHeader("Connection", "close");
				resolve(null);
				return;
			}
			chunks.push(c);
		});
		req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		req.on("error", reject);
	});
}

function setSecurityHeaders(res: http.ServerResponse): void {
	res.setHeader("X-Content-Type-Options", "nosniff");
	res.setHeader("Referrer-Policy", "no-referrer");
}

function setCommonHeaders(res: http.ServerResponse, formAction: "none" | "self" = "none"): void {
	res.setHeader("Cache-Control", "no-store");
	res.setHeader(
		"Content-Security-Policy",
		`default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action '${formAction}'; frame-ancestors 'none'`,
	);
	// Sign-out form post: same reason as sendLoginPage.
	if (formAction === "self") res.setHeader("Referrer-Policy", "same-origin");
}

function sendLoginPage(res: http.ServerResponse, status: number, message?: string, extra: http.OutgoingHttpHeaders = {}): void {
	const body = renderLoginPage(message);
	res.writeHead(status, {
		"Content-Type": "text/html; charset=utf-8",
		"Content-Length": Buffer.byteLength(body),
		"Cache-Control": "no-store",
		"Content-Security-Policy": LOGIN_CSP,
		"X-Content-Type-Options": "nosniff",
		// Not "no-referrer": that makes the browser send "Origin: null" on the login form post.
		"Referrer-Policy": "same-origin",
		...extra,
	});
	res.end(body);
}

export function createFrontHandler(opts: FrontOptions): (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void> {
	const { kind, allowedOrigins, admin, auth } = opts;
	const remote = kind === "remote";
	if (remote && !auth) throw new Error("remote listener needs auth");
	const startedAt = opts.startedAt ?? Date.now();
	const originAllowed = (origin: string | undefined): boolean => origin !== undefined && allowedOrigins.includes(origin.toLowerCase());

	async function handleLogin(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
		const { secret, sessions, limiter } = auth!;
		if (!originAllowed(req.headers.origin)) return void sendJson(res, 403, { ok: false, error: "forbidden" });
		const ip = req.socket.remoteAddress ?? "unknown";
		const verdict = limiter.check(ip);
		if (!verdict.ok) {
			const minutes = Math.ceil(verdict.retryAfterSec / 60);
			return void sendLoginPage(res, 429, `Too many attempts, try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`, {
				"Retry-After": verdict.retryAfterSec,
			});
		}
		if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/x-www-form-urlencoded")) {
			return void sendJson(res, 415, { ok: false, error: "unsupported media type" });
		}
		const body = await readBody(req, res, MAX_BODY_BYTES);
		if (body === null) {
			return void sendJson(res, 413, { ok: false, error: "request too large" });
		}
		const password = new URLSearchParams(body).get("password") ?? "";
		if (!secretMatches(password, secret)) {
			limiter.fail(ip);
			opts.log(`sign-in failed from ${ip}`);
			return void sendLoginPage(res, 401, "Wrong access key");
		}
		limiter.succeed(ip);
		opts.log(`sign-in ok from ${ip}`);
		redirect(res, "/", { "Set-Cookie": sessionCookie(sessions.create()), "Cache-Control": "no-store" });
	}

	async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
		if (!publicRequestAllowed(req, opts.allowedHosts, allowedOrigins)) return void sendJson(res, 403, { ok: false, error: "forbidden" });

		const method = req.method ?? "GET";
		const url = new URL(req.url ?? "/", `http://127.0.0.1:${opts.publicPort}`);
		const pathname = url.pathname;
		const own = pathname === "/health" || pathname === "/admin" || pathname.startsWith("/admin/") || pathname.startsWith("/__workhub/");
		setSecurityHeaders(res);

		if (remote) {
			if (pathname === LOGIN_PATH && method === "GET") return void sendLoginPage(res, 200);
			if (pathname === LOGIN_PATH && method === "POST") return await handleLogin(req, res);

			const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
			if (!auth!.sessions.validate(token)) {
				if (method === "GET" && String(req.headers.accept ?? "").includes("text/html")) return void sendLoginPage(res, 401);
				return void sendJson(res, 401, { ok: false, error: "sign in required" });
			}
			if (pathname === LOGOUT_PATH && method === "POST") {
				if (!originAllowed(req.headers.origin)) return void sendJson(res, 403, { ok: false, error: "forbidden" });
				auth!.sessions.revoke(token);
				return void redirect(res, LOGIN_PATH, { "Set-Cookie": clearedSessionCookie(), "Cache-Control": "no-store" });
			}
		}

		// Proxied responses keep the canvas's and chat host's own CSP/cache headers.
		const isAdminPage = (pathname === "/admin/" || pathname === "/admin") && method === "GET";
		if (own) setCommonHeaders(res, remote && isAdminPage ? "self" : "none");

		if (pathname === "/health") {
			return void sendJson(res, 200, {
				ok: true,
				supervisor: { pid: process.pid, port: opts.publicPort, uptimeSec: Math.floor((Date.now() - startedAt) / 1000) },
				child: (({ state, pid, generation, restarts }) => ({ state, pid, generation, restarts }))(opts.child.status() as any),
			});
		}

		if (pathname === "/__workhub/admin.js") {
			return void send(res, 200, ADMIN_JS, "text/javascript; charset=utf-8");
		}
		if (pathname === "/__workhub/inject.js") {
			return void send(res, 200, renderInjectJs({ signOut: remote }), "text/javascript; charset=utf-8");
		}

		if (pathname === "/admin/status") {
			return void sendJson(res, 200, admin.status());
		}
		if (pathname === "/admin/logs") {
			const n = Math.max(1, Math.min(500, Number(url.searchParams.get("n")) || 200));
			return void send(res, 200, admin.logs(n).join("\n") + "\n");
		}

		const isAdminAction = method === "POST" && (pathname === "/admin/restart" || pathname === "/admin/stop" || pathname === "/admin/upgrade");
		if (isAdminAction) {
			// A cross-site page cannot forge a matching Origin; the CLI has no Origin but holds the token (loopback only).
			const tokenHeader = req.headers["x-workhub-admin-token"];
			const byToken = !remote && typeof tokenHeader === "string" && secretMatches(tokenHeader, opts.adminToken);
			if (!originAllowed(req.headers.origin) && !byToken) return void sendJson(res, 403, { ok: false, error: "forbidden" });
		}

		// null: over the cap, already answered 413.
		async function forceFlag(): Promise<boolean | null> {
			const body = await readBody(req, res, MAX_BODY_BYTES).catch(() => "");
			if (body === null) {
				sendJson(res, 413, { ok: false, error: "request too large" });
				return null;
			}
			try {
				return Boolean(JSON.parse(body || "{}").force);
			} catch {
				return false;
			}
		}

		if (pathname === "/admin/restart" && method === "POST") {
			const force = await forceFlag();
			if (force === null) return;
			sendJson(res, 202, { ok: true, generation: admin.restart(force) });
			return;
		}
		if (pathname === "/admin/stop" && method === "POST") {
			const force = await forceFlag();
			if (force === null) return;
			sendJson(res, 202, { ok: true });
			await admin.stop(force);
			return;
		}
		if (pathname === "/admin/upgrade" && method === "POST") {
			if (!admin.upgrade()) return void sendJson(res, 409, { ok: false, error: "upgrade already running" });
			return void sendJson(res, 202, { ok: true });
		}
		if (isAdminPage) {
			return void send(res, 200, renderStatusPage({ signOut: remote }), "text/html; charset=utf-8");
		}

		return proxyRequest(req, res, { canvasPort: opts.canvasPort, chatPort: opts.chatPort, child: opts.child });
	}

	return async (req, res) => {
		try {
			await handle(req, res);
		} catch (err) {
			opts.log(`request handler error: ${err instanceof Error ? err.message : String(err)}`);
			try {
				if (!res.headersSent) sendJson(res, 500, { ok: false, error: "server error" });
				else res.end();
			} catch {
				// ignore
			}
		}
	};
}
