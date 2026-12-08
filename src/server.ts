import { spawn } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { EventBus } from "./bus.ts";
import { openLocalPath, resolveDownload } from "./open-local.ts";
import { HOST_DIR } from "./paths.ts";
import type { SessionHost } from "./session-host.ts";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { AgentsError, abortRun, listAgentRuns, readTranscript, startAgentsWatcher, steerRun } from "./agents.ts";

// Handled by this host, not by an extension: pi's own /new and /resume live in its TUI.
const HOST_COMMANDS = [
	{ name: "new", description: "Start a new session" },
	{ name: "resume", description: "Resume an earlier session" },
];

export interface StartHostServerOptions {
	sessionHost: SessionHost;
	bus: EventBus;
	port?: number;
	uiDir?: string;
	/** True while the supervisor waits for idle before a restart: new prompts are refused. */
	isDraining?: () => boolean;
}

export interface HostServer {
	url: string;
	port: number;
	token: string;
	close(): Promise<void>;
}

const DEFAULT_PORT = 7791;
const MAX_BODY = 256 * 1024;
// /api/prompt alone raises this: a pasted screenshot rides along as base64 (up to 5 images,
// 8 MB each before encoding), well past the plain-text cap every other route keeps.
const MAX_PROMPT_BODY = 45 * 1024 * 1024;
const MAX_SSE_CLIENTS = 10;
const PING_MS = 20_000;

// Mirrors the composer's own caps (ui/chat.js) so a request that slips past the client still
// gets a clean 400/413 here instead of reaching the session.
const MAX_PROMPT_IMAGES = 5;
const MAX_PROMPT_IMAGE_BYTES = 8 * 1024 * 1024;
const ALLOWED_IMAGE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

interface PromptImage {
	type: "image";
	data: string;
	mimeType: string;
}

type ImageValidation = { ok: true; images: PromptImage[] } | { ok: false; status: number; error: string };

/** Validates the `images` array of a /api/prompt body into pi's ImageContent shape ({type:"image",
 * data, mimeType}, see node_modules/@earendil-works/pi-ai/dist/types.d.ts), or an error to send back. */
function validatePromptImages(raw: unknown): ImageValidation {
	if (raw === undefined) return { ok: true, images: [] };
	if (!Array.isArray(raw)) return { ok: false, status: 400, error: "images must be an array" };
	if (raw.length > MAX_PROMPT_IMAGES) return { ok: false, status: 400, error: `at most ${MAX_PROMPT_IMAGES} images per message` };
	const images: PromptImage[] = [];
	for (const entry of raw) {
		if (!entry || typeof entry !== "object") return { ok: false, status: 400, error: "invalid image entry" };
		const { data, mimeType } = entry as { data?: unknown; mimeType?: unknown };
		if (typeof mimeType !== "string" || !ALLOWED_IMAGE_MIME_TYPES.has(mimeType)) return { ok: false, status: 400, error: `unsupported image type: ${mimeType}` };
		if (typeof data !== "string" || data.length === 0 || !BASE64_RE.test(data)) return { ok: false, status: 400, error: "invalid image data" };
		// Decoded size is ~3/4 of the base64 length; good enough for a cap check without actually decoding.
		if (Math.floor((data.length * 3) / 4) > MAX_PROMPT_IMAGE_BYTES) return { ok: false, status: 413, error: "image too large" };
		images.push({ type: "image", data, mimeType });
	}
	return { ok: true, images };
}

// No iframe anywhere: the canvas page embeds chat as a drawer that calls this host's API
// directly (cross-origin, see CORS_ORIGINS below), not by framing this page.
const CSP =
	"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; " +
	"base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

// Run standalone, the canvas page is the only cross-origin caller of this API (its chat drawer
// talks to this host directly). The pop-out chat window is served BY this host, so it is
// same-origin and needs no CORS entry. Under the supervisor both pages come through its public
// port, which proxies this host at /chat and presents every request as same-origin, so no CORS
// entry is needed for it. env.ts sets CANVAS_ORIGIN_PORT to the workhub canvas port.
const CANVAS_ORIGIN_PORT = process.env.CANVAS_ORIGIN_PORT ?? "7789";
const CORS_ORIGINS = new Set([`http://127.0.0.1:${CANVAS_ORIGIN_PORT}`, `http://localhost:${CANVAS_ORIGIN_PORT}`]);

const STATIC_FILES: Record<string, [string, string]> = {
	"/": ["index.html", "text/html; charset=utf-8"],
	"/app.css": ["app.css", "text/css; charset=utf-8"],
	"/app.js": ["app.js", "text/javascript; charset=utf-8"],
	"/chat.js": ["chat.js", "text/javascript; charset=utf-8"],
	"/chat.css": ["chat.css", "text/css; charset=utf-8"],
	"/markdown.js": ["markdown.js", "text/javascript; charset=utf-8"],
	"/agents.js": ["agents.js", "text/javascript; charset=utf-8"],
};

function tokenMatches(given: string | undefined | null, token: string): boolean {
	if (typeof given !== "string" || given.length === 0) return false;
	const a = Buffer.from(given, "utf8");
	const b = Buffer.from(token, "utf8");
	if (a.length !== b.length) return false;
	return crypto.timingSafeEqual(a, b);
}

function send(res: http.ServerResponse, status: number, body: string, contentType = "text/plain; charset=utf-8"): void {
	res.writeHead(status, { "Content-Type": contentType, "Content-Length": Buffer.byteLength(body) });
	res.end(body);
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
	409: "conflict",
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

/** Same shape as the chat-host extension's ChatOptions (adapter.ts); not imported across repos
 * per the file-header note above, only the shape is shared. */
/** Models the picker offers: the session's enabledModels scope, or every available model when
 * enabledModels is unset (the terminal's model cycling uses the same rule). */
function pickableModels(session: SessionHost["session"]) {
	const scoped = session.scopedModels;
	return scoped.length > 0 ? scoped.map((s) => s.model) : session.modelRuntime.getAvailableSnapshot();
}

function buildOptions(session: SessionHost["session"]) {
	const current = session.model;
	const available = pickableModels(session);
	const models = available
		.map((m) => ({ provider: m.provider, id: m.id, name: m.name }))
		.sort((a, b) => {
			const aCurrent = current && a.provider === current.provider ? 0 : 1;
			const bCurrent = current && b.provider === current.provider ? 0 : 1;
			return aCurrent - bCurrent;
		});
	return {
		models,
		model: current ? { provider: current.provider, id: current.id } : null,
		thinkingLevels: session.supportsThinking() ? session.getAvailableThinkingLevels() : [],
		thinkingLevel: session.thinkingLevel ?? null,
	};
}

const IMAGE_TOOLS = new Set(["canvas_image", "canvas_screenshot"]);

function messageSummary(m: any): unknown {
	// Pass transcript messages through mostly as-is; they are already the documented
	// AgentMessage shapes from docs/message-types.md. The browser escapes all text itself.
	// Tool details are left out (they can be large), except the image list of the image tools.
	const images = IMAGE_TOOLS.has(m.toolName) && Array.isArray(m.details?.images) ? m.details.images : undefined;
	return {
		details: images ? { images } : undefined,
		role: m.role,
		content: m.content,
		timestamp: m.timestamp,
		toolName: m.toolName,
		toolCallId: m.toolCallId,
		isError: m.isError,
		command: m.command,
		output: m.output,
		customType: m.customType,
	};
}

// The chief-of-staff session runs for days and can accumulate thousands of messages; sending the
// whole array on every init/reconnect is what makes the drawer slow to open. "user" and
// "assistant" messages are what the client counts as a message (tool results ride along with
// their owning toolCall); a page boundary always falls on one of those, so a toolResult/
// bashExecution/custom entry is never split from the user/assistant message it belongs with.
const INIT_TRANSCRIPT_LIMIT = 150;

/**
 * Returns the `limit` counted (user/assistant) messages ending `before` counted messages back
 * from the tail, plus any non-counted entries (toolResult, bashExecution, custom) interspersed
 * among them. `before=0` is the most recent page; `before=N` skips the N most recent counted
 * messages, so repeated calls with a growing `before` page backward through history regardless
 * of how many new live messages have since been appended at the tail. `limit=Infinity` returns
 * everything back to the start of the session.
 */
function transcriptPage(messages: any[], before: number, limit: number): { messages: any[]; total: number; hasMore: boolean } {
	const counted: number[] = [];
	for (let i = 0; i < messages.length; i++) {
		if (messages[i].role === "user" || messages[i].role === "assistant") counted.push(i);
	}
	const total = counted.length;
	const endCount = total - before;
	if (endCount <= 0) return { messages: [], total, hasMore: false };
	const startCount = Math.max(0, endCount - limit);
	const startRaw = counted[startCount];
	const endRaw = endCount < total ? counted[endCount] : messages.length;
	return { messages: messages.slice(startRaw, endRaw), total, hasMore: startCount > 0 };
}

export async function startHostServer(options: StartHostServerOptions): Promise<HostServer> {
	const host = "127.0.0.1";
	const sessionHost = options.sessionHost;
	let session = sessionHost.session;
	const uiDir = options.uiDir ?? path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "ui");
	const token = crypto.randomBytes(32).toString("hex");
	const sseClients = new Set<http.ServerResponse>();
	let boundPort = 0;

	function hostOk(req: http.IncomingMessage): boolean {
		const h = req.headers.host;
		return h === `127.0.0.1:${boundPort}` || h === `localhost:${boundPort}`;
	}

	function ownOriginOk(origin: string): boolean {
		return origin === `http://127.0.0.1:${boundPort}` || origin === `http://localhost:${boundPort}`;
	}

	/** The canvas page's chat drawer calls this API cross-origin; the pop-out page is served
	 * by this host (same-origin) and needs no CORS entry. */
	function corsOriginOk(origin: string): boolean {
		return CORS_ORIGINS.has(origin);
	}

	function originOk(origin: string): boolean {
		return ownOriginOk(origin) || corsOriginOk(origin);
	}

	function applyCors(req: http.IncomingMessage, res: http.ServerResponse): void {
		const origin = req.headers.origin;
		if (typeof origin === "string" && corsOriginOk(origin)) {
			res.setHeader("Access-Control-Allow-Origin", origin);
			res.setHeader("Vary", "Origin");
		}
	}

	function readBody(req: http.IncomingMessage, res: http.ServerResponse, maxBytes = MAX_BODY): Promise<string | null> {
		return new Promise((resolve) => {
			const chunks: Buffer[] = [];
			let size = 0;
			let done = false;
			req.on("data", (chunk: Buffer) => {
				if (done) return;
				size += chunk.length;
				if (size > maxBytes) {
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

	function serveStatic(res: http.ServerResponse, pathname: string): void {
		const entry = STATIC_FILES[pathname];
		if (!entry) return fail(res, 404);
		let body: string;
		try {
			body = fs.readFileSync(path.join(uiDir, entry[0]), "utf8");
		} catch {
			return fail(res, 404);
		}
		if (pathname === "/") body = body.split("__TOKEN__").join(token);
		send(res, 200, body, entry[1]);
	}

	// Tracks whether a pop-out chat window is currently connected, so a late-joining drawer
	// (different origin, no BroadcastChannel) can learn the current state from the "init" frame.
	// Driven by the pop-out's own SSE connection, not a POST+pagehide pair: a crashed or
	// force-closed pop-out tab never fires pagehide, and its dead socket may not even raise
	// "close" promptly (Node only notices on the next failed write, e.g. the ping timer or a
	// broadcast) -- so every path that drops a client goes through removeClient, which is the
	// one place that resets this state.
	let popoutOpen = false;
	let popoutSseClient: http.ServerResponse | null = null;

	function removeClient(client: http.ServerResponse): void {
		if (!sseClients.delete(client)) return;
		if (popoutSseClient === client) {
			popoutSseClient = null;
			popoutOpen = false;
			broadcast("popout_state", { open: false });
		}
	}

	function broadcast(eventName: string, data: unknown): void {
		if (sseClients.size === 0) return;
		const frame = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
		for (const client of sseClients) {
			try {
				client.write(frame);
			} catch {
				removeClient(client);
			}
		}
	}

	// Mirrors the "queue_update" SSE event shape so the UI can feed either one into the same
	// handleQueueUpdate(). Without this, a page load/reconnect shows an empty queue line until
	// the next queue_update fires, even if messages are still (or stuck) waiting.
	function queueSnapshot() {
		return { steering: session.getSteeringMessages(), followUp: session.getFollowUpMessages() };
	}

	function snapshot() {
		const page = transcriptPage(session.messages, 0, INIT_TRANSCRIPT_LIMIT);
		return {
			transcript: page.messages.map(messageSummary),
			transcriptTotal: page.total,
			transcriptHasMore: page.hasMore,
			model: session.model ? { provider: session.model.provider, id: session.model.id } : undefined,
			thinkingLevel: session.thinkingLevel,
			activeTools: session.getActiveToolNames(),
			isIdle: session.isIdle,
			extensionNames: sessionHost.extensionNames(),
			sessionFile: session.sessionFile,
			popoutOpen,
			options: buildOptions(session),
			agents: listAgentRuns(),
			queue: queueSnapshot(),
		};
	}

	function openSse(req: http.IncomingMessage, res: http.ServerResponse, isPopout: boolean): void {
		if (sseClients.size >= MAX_SSE_CLIENTS) return fail(res, 503);
		res.writeHead(200, {
			"Content-Type": "text/event-stream; charset=utf-8",
			Connection: "keep-alive",
			"X-Accel-Buffering": "no",
		});
		// A crashed/killed peer leaves a half-open socket with no further FIN/RST; without
		// keepalive, Node (and thus the pop-out-state cleanup above) can take a very long time
		// to notice. A short keepalive bounds that to roughly PING_MS either way.
		req.socket.setKeepAlive(true, 10_000);
		sseClients.add(res);
		if (isPopout) {
			popoutSseClient = res;
			popoutOpen = true;
			broadcast("popout_state", { open: true });
		}
		req.on("close", () => {
			removeClient(res);
		});
		res.write(`retry: 2000\nevent: init\ndata: ${JSON.stringify(snapshot())}\n\n`);
	}

	function onSessionEvent(event: any): void {
		broadcast(event.type, event);
		// model_select is a pass-through core AgentEvent; thinking_level_changed is AgentSession's own
		// renamed version of the core thinking_level_select event (see agent-session.d.ts). Both fire
		// for any source: this host's own /api/options POST below, or another caller driving the same
		// AgentSession object directly.
		if (event.type === "model_select" || event.type === "thinking_level_changed") {
			broadcast("options", buildOptions(session));
		}
	}
	let unsubscribeSessionEvents = session.subscribe(onSessionEvent);
	// /new and /resume replace the AgentSession; follow it and re-send the transcript.
	const unsubscribeSessionChanged = sessionHost.onSessionChanged((next) => {
		unsubscribeSessionEvents();
		session = next;
		unsubscribeSessionEvents = session.subscribe(onSessionEvent);
		broadcast("init", snapshot());
	});
	function unsubscribeSession(): void {
		unsubscribeSessionEvents();
		unsubscribeSessionChanged();
	}

	async function resumePicker(): Promise<void> {
		const sessions = (await SessionManager.list(session.sessionManager.getCwd()))
			.filter((info) => info.path !== session.sessionFile)
			.sort((a, b) => b.modified.getTime() - a.modified.getTime())
			.slice(0, 20);
		if (sessions.length === 0) {
			sessionHost.uiContext.notify("No other sessions to resume", "info");
			return;
		}
		const labels = sessions.map(
			(info) => `${info.modified.toISOString().slice(0, 16).replace("T", " ")}  ${(info.name ?? info.firstMessage ?? "").slice(0, 60)}`,
		);
		const picked = await sessionHost.uiContext.select("Resume session", labels);
		const index = labels.indexOf(picked);
		if (index < 0) return;
		await sessionHost.runtime.switchSession(sessions[index].path);
	}

	const unsubscribeBus = options.bus.on((name, data) => broadcast(name, data));

	const agentsWatcher = startAgentsWatcher((runs) => broadcast("agents", { runs }));
	// The subagent extension's /agent command and ctrl+alt+a call this instead of launching a
	// Windows Terminal tab when the workhub web host is the one running it.
	const OPEN_RUN_KEY = Symbol.for("workhub.open-run");
	(globalThis as any)[OPEN_RUN_KEY] = (id: string) => broadcast("agents_open", { id });

	async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
		res.setHeader("Cache-Control", "no-store");
		res.setHeader("X-Content-Type-Options", "nosniff");
		res.setHeader("Referrer-Policy", "no-referrer");
		res.setHeader("Content-Security-Policy", CSP);
		applyCors(req, res);

		const method = req.method ?? "";
		if (!hostOk(req)) return fail(res, 403);
		const origin = req.headers.origin;
		if (origin !== undefined && !originOk(origin)) return fail(res, 403);
		if (method === "OPTIONS") {
			// CORS preflight for the canvas drawer's cross-origin fetch calls. No auth: the real
			// request still needs the token, and a preflight carries no side effects.
			if (typeof origin !== "string" || !corsOriginOk(origin)) return fail(res, 403);
			res.writeHead(204, {
				"Access-Control-Allow-Methods": "GET, POST, OPTIONS",
				"Access-Control-Allow-Headers": "X-Canvas-Host-Token, Content-Type",
				"Access-Control-Max-Age": "600",
			});
			return void res.end();
		}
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

		// The page's own CSS/JS carry no secrets (the token is only injected into "/"), and the browser
		// fetches them without ?t=, so they are served without a token.
		if (method === "GET" && pathname !== "/" && STATIC_FILES[pathname]) return serveStatic(res, pathname);
		if (method === "GET" && pathname === "/favicon.ico") {
			res.writeHead(204);
			return void res.end();
		}

		// EventSource can't send custom headers, and plain GETs are convenient to curl with
		// ?t=; only state-changing POST endpoints require the header (never just the URL,
		// which can leak via logs/history).
		const headerToken = req.headers["x-canvas-host-token"];
		const queryToken = url.searchParams.get("t");
		const headerRequired =
			pathname === "/api/prompt" ||
			pathname === "/api/abort" ||
			pathname === "/api/ui-response" ||
			pathname === "/api/context" ||
			pathname === "/api/jump" ||
			pathname === "/api/options" ||
			pathname === "/api/open" ||
			pathname === "/api/queue/clear" ||
			pathname === "/api/agents/steer" ||
			pathname === "/api/agents/abort";
		const presented = headerRequired ? (typeof headerToken === "string" ? headerToken : undefined) : ((typeof headerToken === "string" ? headerToken : undefined) ?? queryToken);
		if (!tokenMatches(presented, token)) return fail(res, 401);

		if (pathname === "/api/transcript") {
			if (method !== "GET") return fail(res, 405);
			// No query params: the full snapshot, as before (the standalone page's only consumer).
			// With limit/before: just a transcript page, for the drawer's "show earlier"/"show all".
			const limitParam = url.searchParams.get("limit");
			const beforeParam = url.searchParams.get("before");
			if (limitParam === null && beforeParam === null) return sendJson(res, 200, snapshot());
			const before = Math.max(0, Number(beforeParam) || 0);
			const limit = limitParam === null ? Infinity : Math.max(0, Number(limitParam) || 0);
			const page = transcriptPage(session.messages, before, limit);
			return sendJson(res, 200, { messages: page.messages.map(messageSummary), total: page.total, hasMore: page.hasMore });
		}
		if (pathname === "/api/context") {
			// "Chat about this" on a canvas card/todo: relayed the same way as popout state so it
			// reaches whichever view (drawer or pop-out) is currently the active composer.
			if (method !== "POST") return fail(res, 405);
			const body = await readBody(req, res);
			if (body === null) return;
			let parsed: { text?: string; nonce?: string };
			try {
				parsed = JSON.parse(body);
			} catch {
				return fail(res, 400);
			}
			const text = typeof parsed.text === "string" ? parsed.text.slice(0, 2000) : "";
			if (!text) return fail(res, 400, "empty context");
			const nonce = typeof parsed.nonce === "string" ? parsed.nonce.slice(0, 100) : undefined;
			broadcast("context_set", { text, nonce });
			return sendJson(res, 200, { ok: true });
		}
		if (pathname === "/api/jump") {
			// "Jump to conversation" on a canvas to-do; reaches drawer and pop-out like context_set.
			if (method !== "POST") return fail(res, 405);
			const body = await readBody(req, res);
			if (body === null) return;
			let parsed: { anchor?: string };
			try {
				parsed = JSON.parse(body);
			} catch {
				return fail(res, 400);
			}
			const anchor = parsed.anchor;
			if (typeof anchor !== "string" || !/^(user|custom|assistant):\d{1,16}$/.test(anchor)) return fail(res, 400, "bad anchor");
			broadcast("jump_to", { anchor });
			return sendJson(res, 200, { ok: true });
		}
		if (pathname === "/api/options") {
			if (method === "GET") return sendJson(res, 200, buildOptions(session));
			if (method !== "POST") return fail(res, 405);
			const body = await readBody(req, res);
			if (body === null) return;
			let parsed: { model?: { provider?: string; id?: string }; thinkingLevel?: string };
			try {
				parsed = JSON.parse(body);
			} catch {
				return fail(res, 400);
			}
			// Validated against the snapshot taken before any mutation below: a combined
			// {model, thinkingLevel} request validates thinkingLevel against the model being
			// replaced, not the new one.
			const current = buildOptions(session);
			if (parsed.model !== undefined) {
				const { provider, id } = parsed.model;
				if (typeof provider !== "string" || typeof id !== "string") return fail(res, 400, "model requires provider and id");
				const found = pickableModels(session).find((m) => m.provider === provider && m.id === id);
				if (!found) return fail(res, 400, "unknown model");
				try {
					await session.setModel(found);
				} catch (err) {
					return fail(res, 409, err instanceof Error ? err.message : String(err));
				}
			}
			if (parsed.thinkingLevel !== undefined) {
				if (typeof parsed.thinkingLevel !== "string" || !current.thinkingLevels.includes(parsed.thinkingLevel as never)) return fail(res, 400, "unknown thinking level");
				try {
					session.setThinkingLevel(parsed.thinkingLevel as never);
				} catch (err) {
					return fail(res, 409, err instanceof Error ? err.message : String(err));
				}
			}
			return sendJson(res, 200, { ok: true, options: buildOptions(session) });
		}
		if (pathname === "/api/commands") {
			if (method !== "GET") return fail(res, 405);
			try {
				const runner = (session as any)._extensionRunner;
				const commands = runner?.getRegisteredCommands?.() ?? [];
				// Prompt templates and skills, as pi's own getCommands lists them: session.prompt expands
				// "/<template>" and "/skill:<name>" (skills only while enableSkillCommands is on).
				const s = session as any;
				const templates = s.promptTemplates ?? [];
				const skills = s.settingsManager?.getEnableSkillCommands?.() === false ? [] : (s.resourceLoader?.getSkills?.().skills ?? []);
				return sendJson(res, 200, [
					...HOST_COMMANDS,
					...commands.map((c: any) => ({ name: c.invocationName ?? c.name, description: c.description })),
					...templates.map((t: any) => ({ name: t.name, description: t.description })),
					...skills.map((k: any) => ({ name: `skill:${k.name}`, description: k.description })),
				]);
			} catch {
				return sendJson(res, 200, []);
			}
		}
		if (pathname === "/api/events") {
			if (method !== "GET") return fail(res, 405);
			return openSse(req, res, url.searchParams.get("popout") === "1");
		}
		if (pathname === "/api/prompt") {
			if (method !== "POST") return fail(res, 405);
			const body = await readBody(req, res, MAX_PROMPT_BODY);
			if (body === null) return;
			let parsed: { text?: string; mode?: "send" | "steer" | "followup"; images?: unknown };
			try {
				parsed = JSON.parse(body);
			} catch {
				return fail(res, 400);
			}
			const text = typeof parsed.text === "string" ? parsed.text : "";
			const imageValidation = validatePromptImages(parsed.images);
			if (!imageValidation.ok) return fail(res, imageValidation.status, imageValidation.error);
			const images = imageValidation.images;
			if (text.trim().length === 0 && images.length === 0) return fail(res, 400, "empty prompt");
			if (options.isDraining?.()) return fail(res, 503, "workhub is restarting");
			const mode = parsed.mode ?? "send";
			try {
				// session.steer()/followUp() queue unconditionally: they don't check isIdle the way
				// prompt() does. The Steer/Follow-up buttons only show while a run is active, but the
				// POST can land just after that run settles (steer typed right as the reply finishes).
				// Queuing then orphans the message forever: nothing is running to ever drain the
				// queue, so it sits in the queue line looking "stuck". Fall back to a normal send.
				if ((mode === "steer" || mode === "followup") && session.isIdle) {
					session.prompt(text, images.length > 0 ? { images } : undefined).catch((err: unknown) => {
						broadcast("host_error", { message: err instanceof Error ? err.message : String(err) });
					});
					return sendJson(res, 202, { ok: true, result: "started" });
				}
				if (mode === "steer") {
					const result = await session.steer(text, images.length > 0 ? images : undefined);
					return sendJson(res, 202, { ok: true, result });
				}
				if (mode === "followup") {
					const result = await session.followUp(text, images.length > 0 ? images : undefined);
					return sendJson(res, 202, { ok: true, result });
				}
				const hostCommand = text.trim();
				if (hostCommand === "/new" || hostCommand === "/resume") {
					if (!session.isIdle) return fail(res, 409, "session is busy");
					const run = hostCommand === "/new" ? sessionHost.runtime.newSession().then(() => {}) : resumePicker();
					run.catch((err: unknown) => {
						broadcast("host_error", { message: err instanceof Error ? err.message : String(err) });
					});
					return sendJson(res, 202, { ok: true, result: "started" });
				}
				if (!session.isIdle) return fail(res, 409, "session is busy; use mode steer or followup");
				// Fire-and-forget: prompt() resolves only once the whole run (and
				// retries) finish. The browser follows progress over SSE instead.
				session.prompt(text, images.length > 0 ? { images } : undefined).catch((err: unknown) => {
					broadcast("host_error", { message: err instanceof Error ? err.message : String(err) });
				});
				return sendJson(res, 202, { ok: true, result: "started" });
			} catch (err) {
				return fail(res, 500, err instanceof Error ? err.message : String(err));
			}
		}
		if (pathname === "/api/queue/clear") {
			if (method !== "POST") return fail(res, 405);
			session.clearQueue();
			broadcast("queue_update", queueSnapshot());
			return sendJson(res, 200, { ok: true });
		}
		if (pathname === "/api/abort") {
			if (method !== "POST") return fail(res, 405);
			await session.abort();
			return sendJson(res, 200, { ok: true });
		}
		if (pathname === "/api/agents") {
			if (method !== "GET") return fail(res, 405);
			return sendJson(res, 200, { runs: listAgentRuns() });
		}
		if (pathname === "/api/agents/transcript") {
			if (method !== "GET") return fail(res, 405);
			const id = url.searchParams.get("id");
			if (!id) return fail(res, 400, "missing id");
			const fromParam = url.searchParams.get("from");
			const from = fromParam === null ? undefined : Number(fromParam);
			if (from !== undefined && (!Number.isInteger(from) || from < 0)) return fail(res, 400, "invalid from");
			try {
				return sendJson(res, 200, readTranscript(id, from));
			} catch (err) {
				if (err instanceof AgentsError) return fail(res, err.status, err.message);
				throw err;
			}
		}
		if (pathname === "/api/agents/steer") {
			if (method !== "POST") return fail(res, 405);
			const body = await readBody(req, res);
			if (body === null) return;
			let parsed: { id?: string; message?: string };
			try {
				parsed = JSON.parse(body);
			} catch {
				return fail(res, 400);
			}
			if (typeof parsed.id !== "string" || typeof parsed.message !== "string") return fail(res, 400, "missing id or message");
			try {
				return sendJson(res, 200, await steerRun(parsed.id, parsed.message));
			} catch (err) {
				if (err instanceof AgentsError) return fail(res, err.status, err.message);
				throw err;
			}
		}
		if (pathname === "/api/agents/abort") {
			if (method !== "POST") return fail(res, 405);
			const body = await readBody(req, res);
			if (body === null) return;
			let parsed: { id?: string };
			try {
				parsed = JSON.parse(body);
			} catch {
				return fail(res, 400);
			}
			if (typeof parsed.id !== "string") return fail(res, 400, "missing id");
			try {
				return sendJson(res, 200, await abortRun(parsed.id));
			} catch (err) {
				if (err instanceof AgentsError) return fail(res, err.status, err.message);
				throw err;
			}
		}
		// The chat page's own window is served normally, but canvas's chat drawer sits inside the
		// Chrome --app window: a plain link there would open in Chrome, and this host has no
		// browser-window chrome of its own to show a local path in either. Both cases route through
		// here, same as canvas's own /api/open.
		// A clicked local path, for a browser that isn't on this machine: ?check=1 says what it is
		// (the page only starts a download for a file); without it the file is sent as an attachment.
		if (pathname === "/api/file") {
			if (method !== "GET") return fail(res, 405);
			const target = resolveDownload(url.searchParams.get("path"));
			if (!target.ok) return fail(res, target.status, target.error);
			if (url.searchParams.get("check") === "1") return sendJson(res, 200, { ok: true, name: target.name, size: target.size ?? null, isDirectory: target.isDirectory });
			if (target.isDirectory) return fail(res, 400, "folder, not a file");
			const ascii = (target.name ?? "download").replace(/[^ -~]|["\\]/g, "_");
			res.writeHead(200, {
				"Content-Type": "application/octet-stream",
				"Content-Length": String(target.size),
				"Content-Disposition": `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(target.name ?? "download")}`,
				"X-Content-Type-Options": "nosniff",
				"Cache-Control": "no-store",
			});
			const stream = fs.createReadStream(target.path as string);
			stream.on("error", () => res.destroy());
			return void stream.pipe(res);
		}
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
			let url2: URL;
			try {
				url2 = new URL(String(parsed.url ?? ""));
			} catch {
				return fail(res, 400);
			}
			if (url2.protocol !== "https:" && url2.protocol !== "http:") return fail(res, 400);
			// rundll32 url.dll takes the URL as one argv entry; no shell, so nothing in it is interpreted.
			const child = spawn("rundll32.exe", ["url.dll,FileProtocolHandler", url2.href], { detached: true, stdio: "ignore", windowsHide: true });
			child.on("error", () => {});
			child.unref();
			return sendJson(res, 200, { ok: true });
		}
		if (pathname === "/api/ui-response") {
			if (method !== "POST") return fail(res, 405);
			const body = await readBody(req, res);
			if (body === null) return;
			let parsed: { id?: string; value?: string; confirmed?: boolean; cancelled?: boolean };
			try {
				parsed = JSON.parse(body);
			} catch {
				return fail(res, 400);
			}
			if (typeof parsed.id !== "string") return fail(res, 400, "missing id");
			const resolved = sessionHost.resolveUiResponse(parsed as any);
			if (!resolved) return fail(res, 404, "no pending dialog with that id");
			return sendJson(res, 200, { ok: true });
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

	const pingTimer = setInterval(() => {
		for (const client of sseClients) {
			try {
				client.write(": ping\n\n");
			} catch {
				removeClient(client);
			}
		}
	}, PING_MS);
	pingTimer.unref();

	// Fixed port, no fallback scan: a scan from here could land on the terminal pi's ports.
	try {
		boundPort = await listen(server, options.port ?? DEFAULT_PORT, host);
	} catch (err) {
		clearInterval(pingTimer);
		unsubscribeSession();
		unsubscribeBus();
		throw err;
	}
	// Unlike the canvas extension (embedded in the long-lived pi process), this is a
	// standalone host: do not unref the server, or the process exits as soon as the
	// startup logs are printed.

	// Token handoff: the CANVAS server reads these (not the other way around), the same
	// direction canvas already uses for its own token file. Canvas is the one adding the
	// chat drawer feature, so it is the side that needs to learn the other server's address;
	// this host does not need to know canvas exists at all. Owner-only like canvas's token file.
	try {
		fs.mkdirSync(HOST_DIR, { recursive: true });
		fs.writeFileSync(path.join(HOST_DIR, "token"), token, { encoding: "utf8", mode: 0o600 });
		fs.writeFileSync(path.join(HOST_DIR, "port"), String(boundPort), { encoding: "utf8", mode: 0o600 });
	} catch {
		// best-effort, same as canvas's own token file
	}

	return {
		url: `http://127.0.0.1:${boundPort}/?t=${token}`,
		port: boundPort,
		token,
		close() {
			return new Promise<void>((resolve) => {
				clearInterval(pingTimer);
				unsubscribeSession();
				unsubscribeBus();
				agentsWatcher.stop();
				delete (globalThis as any)[OPEN_RUN_KEY];
				for (const client of sseClients) {
					try {
						client.end();
					} catch {
						// ignore
					}
				}
				sseClients.clear();
				try {
					fs.rmSync(path.join(HOST_DIR, "token"), { force: true });
					fs.rmSync(path.join(HOST_DIR, "port"), { force: true });
				} catch {
					// best-effort
				}
				server.close(() => resolve());
				server.closeAllConnections();
			});
		},
	};
}
