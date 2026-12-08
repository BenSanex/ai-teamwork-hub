import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { agentDir } from "./agents.ts";
import { IMAGE_CONTENT_TYPES, IMAGE_SRC_RE, imageFileFor, type ImageExt } from "./images.ts";
import { openLocalPath } from "./open-local.ts";
import type { ActionResult, StateStore, Snapshot } from "./state.ts";

export interface StartServerOptions {
	stateStore: StateStore;
	/** Most actions resolve synchronously; a card note delivered to a running lead awaits the steer round-trip first. */
	onAction: (action: unknown) => ActionResult | Promise<ActionResult>;
	/** 0 = any free port. Default 7788, falling back to the next 20 ports. */
	port?: number;
	host?: "127.0.0.1";
	/** Directory holding index.html, app.css, app.js. Default: ./ui next to this file. */
	uiDir?: string;
	/** Interval for the agents-feed poll (see "agent poll" below). Default 3000ms; tests may shorten it. */
	agentsPollMs?: number;
	/** Interval for the usage-limits poll (see "usage poll" below). Default 60000ms; tests may shorten it. */
	usagePollMs?: number;
	/** Directory of content-addressed images served at /images/<sha256>.<ext>. Default: none (route 404s). */
	imagesDir?: string;
}

export interface CanvasServer {
	url: string;
	port: number;
	/** Sends a named SSE event to every board client; returns how many were connected. */
	sendUi(event: string, data: unknown): number;
	close(): Promise<void>;
}

const DEFAULT_PORT = Number(process.env.PI_CANVAS_PORT) || 7788;
const PORT_TRIES = 21;
const MAX_BODY = 64 * 1024;
const MAX_SSE_CLIENTS = 20;
const PING_MS = 20_000;

// The chat host's default port. Run standalone (no supervisor), the chat drawer talks to it
// directly (no iframe), so CSP must allow it as a script/style/connect source. Overridable only
// for test instances that run the host on another port (PI_CODING_AGENT_DIR keeps them pointed
// at the same throwaway token dir). No iframe anywhere: frame-ancestors stays 'none'.
const HOST_PORT = process.env.CANVAS_HOST_PORT_HINT ?? "7790";
const MAX_INLINE_IMAGE_BYTES = 8 * 1024 * 1024;
// Under the supervisor the page is served from its public port, which proxies the chat host at
// this prefix (src/supervisor/proxy.ts): one port for everything, chat calls are same-origin.
const CHAT_BASE = "/chat";

function viaPublicPort(): boolean {
	return !!process.env.WORKHUB_PUBLIC_PORT;
}

function buildCsp(actualHostPort: string | null): string {
	const port = actualHostPort ?? HOST_PORT;
	const hostSrc = viaPublicPort() ? "" : ` http://127.0.0.1:${port} http://localhost:${port}`;
	return (
		`default-src 'none'; script-src 'self'${hostSrc}; style-src 'self'${hostSrc}; ` +
		`connect-src 'self'${hostSrc}; img-src 'self' data:; manifest-src 'self'; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`
	);
}

// The page document is its own opaque-origin sandbox: scripts and forms run, but no network, no
// same-origin access, no popups. Only the board itself may frame it.
const PAGE_FRAME_CSP =
	"sandbox allow-scripts allow-forms; default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; " +
	"form-action 'none'; base-uri 'none'; frame-ancestors 'self'";

// Page theme: light/dark defaults; the board overrides the variables with its own theme tokens by
// postMessage (workhub-theme) on load and on every theme change. No external fonts.
const PAGE_CSS = `
html{--bg:#fff;--fg:#1f2328;--muted:#656d76;--line:#d0d7de;--field:#f6f8fa;--accent:#0969da;--ok:#1a7f37;--warn:#9a6700;--bad:#cf222e;--radius:5px;--font:system-ui,-apple-system,"Segoe UI",sans-serif;--font-head:var(--font);--mono:ui-monospace,Consolas,monospace}
html.wh-dark{--bg:#14171a;--fg:#e6e8ea;--muted:#9aa3ab;--line:#30363d;--field:#1d2227;--accent:#58a6ff;--ok:#3fb950;--warn:#d29922;--bad:#f85149;color-scheme:dark}
html.wh-light{color-scheme:light}
body{margin:0;padding:8px 12px;background:var(--bg);color:var(--fg);font:14px/1.5 var(--font)}
body>:first-child{margin-top:0}body>:last-child{margin-bottom:0}
h1,h2,h3{line-height:1.25;margin:1em 0 .4em;font-family:var(--font-head)}h1{font-size:1.5em}h2{font-size:1.25em}h3{font-size:1.08em}
code,pre,kbd{font-family:var(--mono)}
p{margin:.5em 0}a{color:var(--accent)}
table{border-collapse:collapse;width:100%;margin:.6em 0}th,td{border:1px solid var(--line);padding:5px 8px;text-align:left;vertical-align:top}th{background:var(--field)}
input,select,textarea,button{font:inherit;color:var(--fg);background:var(--field);border:1px solid var(--line);border-radius:var(--radius);padding:4px 8px;box-sizing:border-box;max-width:100%}
textarea{width:100%;min-height:5em}
button{cursor:pointer;background:var(--accent);color:#fff;border-color:var(--accent)}
button:disabled,input:disabled,select:disabled,textarea:disabled{opacity:.6;cursor:not-allowed}
fieldset{border:1px solid var(--line);border-radius:var(--radius);margin:.8em 0;padding:.5em .8em}legend{padding:0 .4em;font-weight:600}
label{display:inline-block;margin:.2em .8em .2em 0}
img{max-width:100%;height:auto}
.muted{color:var(--muted)}
.ok,.warn,.bad{display:inline-block;padding:0 7px;border-radius:9px;font-size:.85em;border:1px solid currentColor}
.ok{color:var(--ok)}.warn{color:var(--warn)}.bad{color:var(--bad)}
.wh-banner{margin:-8px -12px 8px;padding:4px 12px;background:var(--ok);color:#fff;font-weight:600}
`;

// Runs inside the sandboxed page. No backticks or template placeholders: it is embedded as a plain string.
const PAGE_HELPER = String.raw`(function () {
	var cfg = __CONFIG__;
	var answered = false;
	function post(msg) {
		try { parent.postMessage(msg, "*"); } catch (e) {}
	}
	window.workhub = {
		submit: function (obj) { post({ type: "workhub-submit", answer: obj }); },
		jump: function (anchor) { post({ type: "workhub-jump", anchor: String(anchor) }); }
	};
	function formObject(form, submitter) {
		var out = Object.create(null);
		function add(k, val) {
			if (k in out) {
				if (!Array.isArray(out[k])) out[k] = [out[k]];
				out[k].push(val);
			} else {
				out[k] = val;
			}
		}
		new FormData(form).forEach(function (v, k) {
			add(k, typeof v === "string" ? v : (v && v.name) || "");
		});
		// FormData(form) leaves out the clicked button, so an Approve/Reject page would send {}.
		if (submitter && submitter.name && !submitter.disabled && submitter.type !== "image") add(submitter.name, String(submitter.value || ""));
		return out;
	}
	document.addEventListener("submit", function (ev) {
		ev.preventDefault();
		if (!answered) window.workhub.submit(formObject(ev.target, ev.submitter));
	}, true);
	var lastHeight = -1;
	function sendHeight() {
		var h = Math.ceil(document.documentElement.getBoundingClientRect().height);
		if (h === lastHeight) return;
		lastHeight = h;
		post({ type: "workhub-height", height: h });
	}
	var THEME_KEYS = ["bg", "fg", "muted", "line", "field", "accent", "ok", "warn", "bad", "radius", "font", "font-head", "mono"];
	function applyTheme(d) {
		var root = document.documentElement;
		if (d.scheme === "light" || d.scheme === "dark") {
			root.classList.remove("wh-light", "wh-dark");
			root.classList.add("wh-" + d.scheme);
		}
		var vars = d.vars && typeof d.vars === "object" ? d.vars : {};
		for (var i = 0; i < THEME_KEYS.length; i++) {
			var v = vars[THEME_KEYS[i]];
			if (typeof v === "string" && v.length <= 300 && !/[;{}<>\\]/.test(v)) root.style.setProperty("--" + THEME_KEYS[i], v.trim());
		}
	}
	function markAnswered() {
		if (answered) return;
		answered = true;
		document.documentElement.classList.add("wh-answered");
		var banner = document.createElement("div");
		banner.className = "wh-banner";
		banner.textContent = "Answered";
		document.body.insertBefore(banner, document.body.firstChild);
		var fields = document.querySelectorAll("input, button, select, textarea");
		for (var i = 0; i < fields.length; i++) fields[i].disabled = true;
		sendHeight();
	}
	window.addEventListener("message", function (ev) {
		if (ev.source !== parent || !ev.data) return;
		if (ev.data.type === "workhub-answered") markAnswered();
		else if (ev.data.type === "workhub-theme") applyTheme(ev.data);
	});
	// Images and fonts finish after layout; load does not bubble, so listen in the capture phase.
	document.addEventListener("load", sendHeight, true);
	window.addEventListener("load", function () {
		if (cfg.answered) markAnswered();
		sendHeight();
		if (window.ResizeObserver) new ResizeObserver(sendHeight).observe(document.documentElement);
	});
})();`;

const INLINE_IMAGE_RE = /\/images\/[0-9a-f]{64}\.(?:png|jpg|gif|webp)(?![A-Za-z0-9])/g;

/** Best-effort: the chat host may not be running, may not have started yet, or may be stale. */
function readHostHandoff(): { token: string; port: string } | null {
	try {
		const dir = path.join(agentDir(), "canvas-host");
		const token = fs.readFileSync(path.join(dir, "token"), "utf8").trim();
		const port = fs.readFileSync(path.join(dir, "port"), "utf8").trim();
		if (!token || !/^\d+$/.test(port)) return null;
		return { token, port };
	} catch {
		return null;
	}
}

// Fixed allowlist: request path -> [file name, content type]. No other path ever touches the disk.
const STATIC_FILES: Record<string, [string, string]> = {
	"/": ["index.html", "text/html; charset=utf-8"],
	"/app.css": ["app.css", "text/css; charset=utf-8"],
	"/app.js": ["app.js", "text/javascript; charset=utf-8"],
	"/sanitize.js": ["sanitize.js", "text/javascript; charset=utf-8"],
	"/manifest.webmanifest": ["manifest.webmanifest", "application/manifest+json; charset=utf-8"],
	"/icons/icon-192.png": ["icons/icon-192.png", "image/png"],
	"/icons/icon-512.png": ["icons/icon-512.png", "image/png"],
	"/zen/branch.webp": ["zen/branch.webp", "image/webp"],
	"/zen/washi.webp": ["zen/washi.webp", "image/webp"],
};

// Panes a window can be popped out to via POST /api/popout. "hub" is the whole page (no ?pane=).
const POPOUT_PANE_IDS = new Set(["hub", "queue", "needs", "todos", "workstreams", "activity", "lab", "sketch"]);
const POPOUT_WINDOW: Record<string, { w: number; h: number }> = {
	hub: { w: 1280, h: 860 },
	queue: { w: 560, h: 760 },
	needs: { w: 560, h: 760 },
	todos: { w: 560, h: 760 },
	workstreams: { w: 720, h: 860 },
	activity: { w: 560, h: 760 },
	lab: { w: 480, h: 520 },
	sketch: { w: 760, h: 860 },
};
// One pane per agent run, watched live from a card's agent row: "agent:<sessionId>". sessionId
// format matches src/agents.ts's own ID_RE so the two stay in lockstep.
const AGENT_PANE_RE = /^agent:[A-Za-z0-9-]{8,100}$/;
const AGENT_POPOUT_WINDOW = { w: 720, h: 760 };
function isValidPane(pane: string): boolean {
	return POPOUT_PANE_IDS.has(pane) || AGENT_PANE_RE.test(pane);
}

/** Chrome first, then Edge; the user's normal profile (no --user-data-dir) so logins/extensions are theirs. */
function findAppBrowser(): { exe: string; launcher: "chrome" | "edge" } | null {
	const programFiles = process.env["ProgramFiles"] ?? "C:\\Program Files";
	const programFilesX86 = process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)";
	const localAppData = process.env["LocalAppData"] ?? "";
	const chromeCandidates = [
		path.join(programFiles, "Google", "Chrome", "Application", "chrome.exe"),
		path.join(programFilesX86, "Google", "Chrome", "Application", "chrome.exe"),
		localAppData ? path.join(localAppData, "Google", "Chrome", "Application", "chrome.exe") : "",
	].filter(Boolean);
	for (const exe of chromeCandidates) {
		if (fs.existsSync(exe)) return { exe, launcher: "chrome" };
	}
	const edgeCandidates = [
		path.join(programFiles, "Microsoft", "Edge", "Application", "msedge.exe"),
		path.join(programFilesX86, "Microsoft", "Edge", "Application", "msedge.exe"),
		localAppData ? path.join(localAppData, "Microsoft", "Edge", "Application", "msedge.exe") : "",
	].filter(Boolean);
	for (const exe of edgeCandidates) {
		if (fs.existsSync(exe)) return { exe, launcher: "edge" };
	}
	return null;
}

function send(res: http.ServerResponse, status: number, body: string | Buffer, contentType = "text/plain; charset=utf-8"): void {
	const buf = typeof body === "string" ? Buffer.from(body, "utf8") : body;
	res.writeHead(status, { "Content-Type": contentType, "Content-Length": buf.length });
	res.end(buf);
}

function sendJson(res: http.ServerResponse, status: number, value: unknown): void {
	send(res, status, JSON.stringify(value), "application/json; charset=utf-8");
}

const GENERIC: Record<number, string> = {
	400: "bad request",
	401: "unauthorized",
	403: "forbidden",
	404: "not found",
	405: "method not allowed",
	409: "already answered",
	413: "payload too large",
	415: "unsupported media type",
	500: "server error",
	503: "unavailable",
};

function fail(res: http.ServerResponse, status: number, detail?: string): void {
	sendJson(res, status, { ok: false, error: detail ?? GENERIC[status] ?? "error" });
}

function listen(server: http.Server, port: number, host: string): Promise<number> {
	return new Promise((resolve, reject) => {
		const onError = (err: Error) => {
			server.removeListener("listening", onListening);
			reject(err);
		};
		const onListening = () => {
			server.removeListener("error", onError);
			const addr = server.address();
			resolve(typeof addr === "object" && addr ? addr.port : port);
		};
		server.once("error", onError);
		server.once("listening", onListening);
		server.listen(port, host);
	});
}

export async function startServer(options: StartServerOptions): Promise<CanvasServer> {
	const host = options.host ?? "127.0.0.1";
	const store = options.stateStore;
	const uiDir = options.uiDir ?? path.join(path.dirname(fileURLToPath(import.meta.url)), "ui");
	const sseClients = new Set<http.ServerResponse>();
	let boundPort = 0;

	function hostOk(req: http.IncomingMessage): boolean {
		const h = req.headers.host;
		return h === `127.0.0.1:${boundPort}` || h === `localhost:${boundPort}`;
	}

	function originOk(origin: string): boolean {
		return origin === `http://127.0.0.1:${boundPort}` || origin === `http://localhost:${boundPort}`;
	}

	function readBody(req: http.IncomingMessage, res: http.ServerResponse): Promise<string | null> {
		return new Promise((resolve) => {
			const chunks: Buffer[] = [];
			let size = 0;
			let done = false;
			req.on("data", (chunk: Buffer) => {
				if (done) return;
				size += chunk.length;
				if (size > MAX_BODY) {
					done = true;
					res.setHeader("Connection", "close");
					fail(res, 413);
					req.destroy();
					resolve(null);
					return;
				}
				chunks.push(chunk);
			});
			req.on("end", () => {
				if (done) return;
				done = true;
				resolve(Buffer.concat(chunks).toString("utf8"));
			});
			req.on("error", () => {
				if (done) return;
				done = true;
				resolve(null);
			});
		});
	}

	function serveImage(req: http.IncomingMessage, res: http.ServerResponse, pathname: string): void {
		const method = req.method ?? "";
		if (method !== "GET" && method !== "HEAD") return fail(res, 405);
		const site = req.headers["sec-fetch-site"];
		if (site !== undefined && site !== "same-origin" && site !== "none") return fail(res, 403);
		const file = options.imagesDir ? imageFileFor(options.imagesDir, pathname) : null;
		if (!file) return fail(res, 404);
		let raw: Buffer;
		try {
			// lstat: a symlink planted in the images dir must never be followed.
			if (!fs.lstatSync(file).isFile()) return fail(res, 404);
			raw = fs.readFileSync(file);
		} catch {
			return fail(res, 404);
		}
		const ext = pathname.slice(pathname.lastIndexOf(".") + 1) as ImageExt;
		// Content-addressed, so it can be cached forever; overrides the global no-store.
		res.writeHead(200, {
			"Content-Type": IMAGE_CONTENT_TYPES[ext],
			"Content-Length": raw.length,
			"Cache-Control": "private, max-age=31536000, immutable",
			"Cross-Origin-Resource-Policy": "same-origin",
			"Content-Security-Policy": "default-src 'none'; sandbox",
		});
		res.end(method === "HEAD" ? undefined : raw);
	}

	/** Replaces each /images/... reference that exists on disk with a data: URI: the sandboxed frame has an opaque origin, so the image route would refuse it. */
	function inlineImages(html: string): string {
		if (!options.imagesDir) return html;
		const imagesDir = options.imagesDir;
		let total = 0;
		return html.replace(INLINE_IMAGE_RE, (ref) => {
			if (!IMAGE_SRC_RE.test(ref)) return ref;
			const file = imageFileFor(imagesDir, ref);
			if (!file) return ref;
			try {
				if (!fs.lstatSync(file).isFile()) return ref;
				const raw = fs.readFileSync(file);
				if (total + raw.length > MAX_INLINE_IMAGE_BYTES) return ref;
				total += raw.length;
				const ext = ref.slice(ref.lastIndexOf(".") + 1) as ImageExt;
				return `data:${IMAGE_CONTENT_TYPES[ext]};base64,${raw.toString("base64")}`;
			} catch {
				return ref;
			}
		});
	}

	function servePageFrame(req: http.IncomingMessage, res: http.ServerResponse, url: URL, id: string): void {
		if (req.method !== "GET") return fail(res, 405);
		const site = req.headers["sec-fetch-site"];
		if (site !== undefined && site !== "same-origin") return fail(res, 403);
		const page = store.pageGet(id);
		const html = store.pageHtml(id);
		if (!page || html === null) return fail(res, 404);
		const theme = url.searchParams.get("theme") === "light" ? "light" : "dark";
		const config = JSON.stringify({ id: page.id, answered: page.answeredAt !== null }).replace(/</g, "\\u003c");
		const doc =
			`<!doctype html><html class="wh-${theme}"><head><meta charset="utf-8"><style>${PAGE_CSS}</style>` +
			`<script>${PAGE_HELPER.replace("__CONFIG__", () => config)}</script></head><body>${inlineImages(html)}</body></html>`;
		const buf = Buffer.from(doc, "utf8");
		res.writeHead(200, {
			"Content-Type": "text/html; charset=utf-8",
			"Content-Length": buf.length,
			"Cache-Control": "no-store",
			"Content-Security-Policy": PAGE_FRAME_CSP,
		});
		res.end(buf);
	}

	function serveStatic(res: http.ServerResponse, pathname: string): void {
		const entry = STATIC_FILES[pathname];
		if (!entry) return fail(res, 404);
		let raw: Buffer;
		try {
			raw = fs.readFileSync(path.join(uiDir, entry[0]));
		} catch {
			return fail(res, 404);
		}
		if (entry[1].startsWith("image/")) return send(res, 200, raw, entry[1]);
		let body = raw.toString("utf8");
		if (pathname === "/") {
			// Token handoff: canvas reads the chat host's token/port files (it writes them at
			// startup, owner-only). Canvas is the side adding the chat drawer, so it is the one
			// that needs to learn the other server's address; the host does not need to know
			// canvas exists. The base is relative (/chat) under the supervisor. Best-effort: if the
			// host isn't running yet, these come out empty and the drawer shows "chat host not running".
			const handoff = readHostHandoff();
			const hostBase = handoff ? (viaPublicPort() ? CHAT_BASE : `http://127.0.0.1:${handoff.port}`) : "";
			body = body.split("__HOST_TOKEN__").join(handoff?.token ?? "");
			body = body.split("__HOST_BASE__").join(hostBase);
		}
		send(res, 200, body, entry[1]);
	}

	/**
	 * Agent poll: extensions/subagent's run registry is not pushed by the store like cards/todos
	 * are (nothing calls store.changed() when a run record changes on disk), so this is the one
	 * part of the snapshot polled on a timer rather than driven by a mutation. The timer only runs
	 * while at least one browser is actually watching (an open SSE connection) and only broadcasts
	 * when the computed agents list actually changed, so an idle hub with no tab open does zero
	 * extra work and a tab with nothing running triggers no extra network traffic either.
	 */
	const AGENT_POLL_MS = options.agentsPollMs ?? 3000;
	let agentPollTimer: ReturnType<typeof setInterval> | undefined;

	function stopAgentPoll(): void {
		if (agentPollTimer) {
			clearInterval(agentPollTimer);
			agentPollTimer = undefined;
		}
	}

	function pollAgents(): void {
		if (sseClients.size === 0) {
			stopAgentPoll();
			return;
		}
		if (store.refreshAgents()) broadcast(store.snapshot());
	}

	function startAgentPoll(): void {
		if (agentPollTimer) return;
		agentPollTimer = setInterval(pollAgents, AGENT_POLL_MS);
		agentPollTimer.unref?.();
	}

	/**
	 * Usage poll: extensions/subscription-footer's usage-limits registry is cached on its own
	 * refresh schedule (agent_end plus its own throttle/backoff), not pushed by the store like
	 * cards/todos are, so this reads the cache on a slow timer the same way pollAgents reads run
	 * records. 60s default is plenty since the underlying reading itself only moves every few
	 * minutes at best. Runs only while a hub client is watching, same lifecycle as the agent poll.
	 */
	const USAGE_POLL_MS = options.usagePollMs ?? 60_000;
	let usagePollTimer: ReturnType<typeof setInterval> | undefined;

	function stopUsagePoll(): void {
		if (usagePollTimer) {
			clearInterval(usagePollTimer);
			usagePollTimer = undefined;
		}
	}

	function pollUsage(): void {
		if (sseClients.size === 0) {
			stopUsagePoll();
			return;
		}
		if (store.refreshUsage()) broadcast(store.snapshot());
	}

	function startUsagePoll(): void {
		if (usagePollTimer) return;
		usagePollTimer = setInterval(pollUsage, USAGE_POLL_MS);
		usagePollTimer.unref?.();
	}

	function openSse(req: http.IncomingMessage, res: http.ServerResponse): void {
		if (sseClients.size >= MAX_SSE_CLIENTS) return fail(res, 503);
		res.writeHead(200, {
			"Content-Type": "text/event-stream; charset=utf-8",
			Connection: "keep-alive",
			"X-Accel-Buffering": "no",
		});
		sseClients.add(res);
		req.on("close", () => {
			sseClients.delete(res);
			if (sseClients.size === 0) {
				stopAgentPoll();
				stopUsagePoll();
			}
		});
		// First viewer: read agents/usage now so the initial snapshot is current (the polls were idle).
		if (!agentPollTimer) store.refreshAgents();
		if (!usagePollTimer) store.refreshUsage();
		const initial = store.snapshot();
		res.write(`retry: 3000\nevent: snapshot\ndata: ${JSON.stringify(initial)}\n\n`);
		startAgentPoll();
		startUsagePoll();
	}

	async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
		res.setHeader("Cache-Control", "no-store");
		res.setHeader("X-Content-Type-Options", "nosniff");
		res.setHeader("Referrer-Policy", "no-referrer");
		res.setHeader("Content-Security-Policy", buildCsp(readHostHandoff()?.port ?? null));

		const method = req.method ?? "";
		if (!hostOk(req)) return fail(res, 403);
		const origin = req.headers.origin;
		if (origin !== undefined && !originOk(origin)) return fail(res, 403);
		if (method === "POST" && origin === undefined) return fail(res, 403);

		const rawUrl = req.url ?? "";
		if (!rawUrl.startsWith("/")) return fail(res, 400);
		let url: URL;
		try {
			url = new URL(rawUrl, `http://127.0.0.1:${boundPort}`);
		} catch {
			return fail(res, 400);
		}
		const pathname = url.pathname;

		if (pathname.startsWith("/images/")) {
			if (!IMAGE_SRC_RE.test(pathname)) return fail(res, 404);
			return serveImage(req, res, pathname);
		}
		if (pathname.startsWith("/page-frame/")) return servePageFrame(req, res, url, pathname.slice("/page-frame/".length));
		if (pathname === "/api/state") {
			if (method !== "GET") return fail(res, 405);
			return sendJson(res, 200, store.snapshot());
		}
		if (pathname === "/api/history") {
			if (method !== "GET") return fail(res, 405);
			const card = url.searchParams.get("card");
			if (!card) return fail(res, 400);
			return sendJson(res, 200, { events: store.cardHistory(card) });
		}
		if (pathname === "/api/events") {
			if (method !== "GET") return fail(res, 405);
			return openSse(req, res);
		}
		if (pathname === "/api/action") {
			if (method !== "POST") return fail(res, 405);
			const ctype = (req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
			if (ctype !== "application/json") return fail(res, 415);
			const body = await readBody(req, res);
			if (body === null) return;
			let action: unknown;
			try {
				action = JSON.parse(body);
			} catch {
				return fail(res, 400);
			}
			const result = await options.onAction(action);
			if (!result.ok) return fail(res, result.status);
			return sendJson(res, 200, { ok: true, snapshot: store.snapshot() });
		}
		// External links: the app window is Chrome --app, so a plain link would open in Chrome.
		// Hand http(s) URLs to Windows instead, which opens them in the user's default browser. Local
		// file/folder paths (rendered as clickable text elsewhere in the UI) go through
		// openLocalPath instead, which root-checks and never executes the target.
		if (pathname === "/api/open") {
			if (method !== "POST") return fail(res, 405);
			const ctype = (req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
			if (ctype !== "application/json") return fail(res, 415);
			const body = await readBody(req, res);
			if (body === null) return;
			let parsed: { url?: unknown; path?: unknown };
			try {
				parsed = JSON.parse(body);
			} catch {
				return fail(res, 400);
			}
			if (typeof parsed.path === "string") {
				const result = openLocalPath(parsed.path);
				if (!result.ok) return fail(res, result.status, result.error);
				return sendJson(res, 200, { ok: true });
			}
			let url: URL;
			try {
				url = new URL(String(parsed.url ?? ""));
			} catch {
				return fail(res, 400);
			}
			if (url.protocol !== "https:" && url.protocol !== "http:") return fail(res, 400);
			// rundll32 url.dll takes the URL as one argv entry; no shell, so nothing in it is interpreted.
			const child = spawn("rundll32.exe", ["url.dll,FileProtocolHandler", url.href], { detached: true, stdio: "ignore", windowsHide: true });
			child.on("error", () => {});
			child.unref();
			return sendJson(res, 200, { ok: true });
		}
		if (pathname === "/api/popout") {
			if (method !== "POST") return fail(res, 405);
			const ctype = (req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
			if (ctype !== "application/json") return fail(res, 415);
			const body = await readBody(req, res);
			if (body === null) return;
			let payload: unknown;
			try {
				payload = JSON.parse(body);
			} catch {
				return fail(res, 400);
			}
			const pane = (payload as { pane?: unknown } | null)?.pane;
			if (typeof pane !== "string" || !isValidPane(pane)) return fail(res, 400);
			if (process.env.WORKHUB_NO_BROWSER === "1") return fail(res, 404);
			const browser = findAppBrowser();
			if (!browser) return fail(res, 404);
			const dims = POPOUT_WINDOW[pane] ?? AGENT_POPOUT_WINDOW;
			// Through the supervisor's public port when one runs, so pop-outs survive host restarts.
			const windowPort = process.env.WORKHUB_PUBLIC_PORT || boundPort;
			const windowUrl =
				pane === "hub"
					? `http://127.0.0.1:${windowPort}/`
					: `http://127.0.0.1:${windowPort}/?pane=${encodeURIComponent(pane)}`;
			try {
				const child = spawn(browser.exe, [`--app=${windowUrl}`, `--window-size=${dims.w},${dims.h}`], {
					detached: true,
					stdio: "ignore",
					windowsHide: false,
				});
				child.on("error", () => {});
				child.unref();
			} catch {
				return fail(res, 404);
			}
			return sendJson(res, 200, { ok: true, launcher: browser.launcher });
		}
		if (pathname in STATIC_FILES) {
			if (method !== "GET" && method !== "HEAD") return fail(res, 405);
			return serveStatic(res, pathname);
		}
		return fail(res, 404);
	}

	const server = http.createServer((req, res) => {
		handle(req, res).catch(() => {
			try {
				if (!res.headersSent) fail(res, 500);
				else res.end();
			} catch {
				// ignore
			}
		});
	});

	const broadcast = (snap: Snapshot): void => {
		if (sseClients.size === 0) return;
		const frame = `event: snapshot\ndata: ${JSON.stringify(snap)}\n\n`;
		for (const client of sseClients) {
			try {
				client.write(frame);
			} catch {
				sseClients.delete(client);
			}
		}
	};
	const unsubscribe = store.subscribe(broadcast);

	function sendUi(event: string, data: unknown): number {
		const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
		let sent = 0;
		for (const client of sseClients) {
			try {
				client.write(frame);
				sent++;
			} catch {
				sseClients.delete(client);
			}
		}
		return sent;
	}

	const pingTimer = setInterval(() => {
		for (const client of sseClients) {
			try {
				client.write(": ping\n\n");
			} catch {
				sseClients.delete(client);
			}
		}
	}, PING_MS);
	pingTimer.unref();

	const basePort = options.port ?? DEFAULT_PORT;
	const tries = basePort === 0 || process.env.PI_CANVAS_PORT ? 1 : PORT_TRIES;
	let lastErr: unknown;
	for (let i = 0; i < tries; i++) {
		try {
			boundPort = await listen(server, basePort === 0 ? 0 : basePort + i, host);
			lastErr = undefined;
			break;
		} catch (err) {
			lastErr = err;
			if ((err as NodeJS.ErrnoException).code !== "EADDRINUSE") break;
		}
	}
	if (lastErr !== undefined || boundPort === 0) {
		clearInterval(pingTimer);
		unsubscribe();
		throw new Error("canvas server could not bind a port");
	}
	server.unref();

	return {
		url: `http://127.0.0.1:${boundPort}/`,
		port: boundPort,
		sendUi,
		close() {
			return new Promise<void>((resolve) => {
				clearInterval(pingTimer);
				stopAgentPoll();
				stopUsagePoll();
				unsubscribe();
				for (const client of sseClients) {
					try {
						client.end();
					} catch {
						// ignore
					}
				}
				sseClients.clear();
				server.close(() => resolve());
				server.closeAllConnections();
			});
		},
	};
}
