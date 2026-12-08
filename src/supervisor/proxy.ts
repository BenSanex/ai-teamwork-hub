// Reverse proxy from the public port to the host's two loopback servers: /chat/* to the chat
// host (prefix stripped), everything else to the canvas, with "/" HTML injection (restart
// button) and a 503 status-page fallback when the host isn't up. One port is all a remote
// browser needs (an SSH tunnel to 127.0.0.1:<public port>, or the HTTPS listener).
import * as http from "node:http";
import type { ChildManager } from "./child.ts";
import { renderStatusPage } from "./assets.ts";
import { SESSION_COOKIE } from "./auth.ts";

export interface ProxyOptions {
	canvasPort: number;
	chatPort: number;
	child: Pick<ChildManager, "status">;
}

/** The canvas page reaches the chat host under this prefix (see CHAT_BASE in extensions/canvas/server.ts). */
export const CHAT_PREFIX = "/chat";

const HOP_BY_HOP_HEADERS = ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"];
const MAX_BUFFERED_HTML_BYTES = 8 * 1024 * 1024;

/** Host must be one of `allowedHosts` and Origin, when sent, one of `allowedOrigins` (lower-case). Blocks DNS rebinding and cross-site pages. */
export function publicRequestAllowed(req: http.IncomingMessage, allowedHosts: readonly string[], allowedOrigins: readonly string[]): boolean {
	const host = req.headers.host?.toLowerCase();
	if (host === undefined || !allowedHosts.includes(host)) return false;
	const origin = req.headers.origin;
	return origin === undefined || allowedOrigins.includes(origin.toLowerCase());
}

/** The session cookie is the supervisor's; the canvas and chat host must never see it. */
export function stripSessionCookie(cookieHeader: string): string | undefined {
	const kept = cookieHeader.split(";").map((c) => c.trim()).filter((c) => c !== "" && !c.startsWith(`${SESSION_COOKIE}=`));
	return kept.length > 0 ? kept.join("; ") : undefined;
}

function stripHopByHop(headers: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
	const out: http.OutgoingHttpHeaders = { ...headers };
	for (const h of HOP_BY_HOP_HEADERS) delete out[h];
	return out;
}

function sendJsonError(res: http.ServerResponse, status: number, error: string): void {
	const body = JSON.stringify({ ok: false, error });
	res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(body) });
	res.end(body);
}

/** Host down: the status page (with Restart) for the Workhub page itself, 502 for anything else. */
function sendDown(res: http.ServerResponse, isRootGet: boolean): void {
	if (isRootGet) {
		const body = renderStatusPage();
		res.writeHead(503, {
			"Content-Type": "text/html; charset=utf-8",
			"Content-Length": Buffer.byteLength(body),
			"Cache-Control": "no-store",
			"X-Content-Type-Options": "nosniff",
			"Referrer-Policy": "no-referrer",
			"Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
		});
		res.end(body);
		return;
	}
	sendJsonError(res, 502, "workhub host not running");
}

export function proxyRequest(req: http.IncomingMessage, res: http.ServerResponse, opts: ProxyOptions): void {
	const status = opts.child.status();
	const rawUrl = req.url ?? "/";
	// "//host/x" and "/\host/x" would parse as another authority below; nothing legitimate sends them.
	if (!rawUrl.startsWith("/") || rawUrl.startsWith("//") || rawUrl.startsWith("/\\")) return sendJsonError(res, 400, "bad request");
	const url = new URL(rawUrl, "http://localhost");
	const isRootGet = (req.method ?? "GET") === "GET" && url.pathname === "/";

	// The chat page's assets are relative ("chat.css"), so it must load as /chat/, not /chat.
	if (url.pathname === CHAT_PREFIX) {
		res.writeHead(308, { Location: `${CHAT_PREFIX}/${url.search}`, "Content-Length": 0 });
		return void res.end();
	}
	const toChat = url.pathname.startsWith(`${CHAT_PREFIX}/`);
	const port = toChat ? opts.chatPort : opts.canvasPort;
	const upstreamPath = toChat ? url.pathname.slice(CHAT_PREFIX.length) + url.search : rawUrl;

	// Draining still serves: an idle-gated restart can wait a long time for the agent to finish.
	if (status.state !== "running" && status.state !== "draining") return sendDown(res, isRootGet);

	// front.ts has already checked Host and Origin against the listener's allow-list; each upstream checks
	// them again against its own port, so present the request as same-origin to it.
	const headers: http.OutgoingHttpHeaders = { ...req.headers };
	headers.host = `127.0.0.1:${port}`;
	if (headers.origin) headers.origin = `http://127.0.0.1:${port}`;
	delete headers.referer;
	if (typeof headers.cookie === "string") {
		const cookie = stripSessionCookie(headers.cookie);
		if (cookie === undefined) delete headers.cookie;
		else headers.cookie = cookie;
	}
	for (const h of HOP_BY_HOP_HEADERS) delete headers[h];
	if (isRootGet) delete headers["accept-encoding"];

	const upstreamReq = http.request(
		// agent: false: an SSE stream holds its connection for hours; keep it out of the shared pool.
		{ host: "127.0.0.1", port, method: req.method, path: upstreamPath, headers, agent: false },
		(upstreamRes) => {
			upstreamRes.on("error", () => res.destroy());
			upstreamRes.on("aborted", () => res.destroy());
			const wantsInjection =
				isRootGet && upstreamRes.statusCode === 200 && String(upstreamRes.headers["content-type"] ?? "").includes("text/html");

			if (!wantsInjection) {
				// Streams as-is (both /api/events SSE feeds included): no buffering, flush headers now.
				res.writeHead(upstreamRes.statusCode ?? 502, stripHopByHop(upstreamRes.headers));
				res.flushHeaders();
				req.socket.setNoDelay(true);
				if (String(upstreamRes.headers["content-type"] ?? "").startsWith("text/event-stream")) {
					// The upstream's own keepalive now only watches the proxy's loopback socket; this
					// one notices a browser that vanished without a FIN, so its upstream stream closes.
					req.socket.setKeepAlive(true, 10_000);
					req.socket.setTimeout(0);
				}
				upstreamRes.pipe(res);
				return;
			}

			const chunks: Buffer[] = [];
			let bufferedBytes = 0;
			let tooLarge = false;
			upstreamRes.on("data", (chunk: Buffer) => {
				if (tooLarge) return;
				bufferedBytes += chunk.length;
				if (bufferedBytes > MAX_BUFFERED_HTML_BYTES) {
					tooLarge = true;
					upstreamRes.destroy();
					if (!res.headersSent) sendJsonError(res, 502, "upstream response too large");
					return;
				}
				chunks.push(chunk);
			});
			upstreamRes.on("end", () => {
				if (tooLarge) return;
				const injected = `<script src="/__workhub/inject.js" defer></script></head>`;
				const html = Buffer.concat(chunks).toString("utf8").replace("</head>", injected);
				const outHeaders = stripHopByHop(upstreamRes.headers);
				delete outHeaders["content-length"];
				res.writeHead(200, outHeaders);
				res.end(html);
			});
		},
	);
	upstreamReq.on("error", () => {
		if (res.headersSent) return void res.destroy();
		sendDown(res, isRootGet);
	});
	// The browser went away (closed tab, dropped SSE): drop the upstream request too.
	res.on("close", () => {
		if (!res.writableFinished) upstreamReq.destroy();
	});
	req.pipe(upstreamReq);
}
