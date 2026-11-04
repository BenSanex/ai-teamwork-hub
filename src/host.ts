import * as fs from "node:fs";
import * as path from "node:path";
import { AGENT_DIR, CHAT_PORT } from "./env.ts";
import { EventBus } from "./bus.ts";
import { EXCLUDED_EXTENSIONS } from "./excludes.ts";
import { startHostServer } from "./server.ts";
import { createSessionHost } from "./session-host.ts";

const cwd = process.env.WORKHUB_CWD ?? process.cwd();
const bus = new EventBus();

console.log(`workhub: agent dir ${AGENT_DIR}, cwd ${cwd}`);
const sessionHost = await createSessionHost({
	cwd,
	resumeSessionFile: process.env.WORKHUB_RESUME_SESSION || undefined,
	emitUiRequest: (req) => bus.emit("ui_request", req),
	emitUiEvent: (evt) => bus.emit("ui_event", evt),
});

console.log(`workhub: extensions loaded:\n  ${sessionHost.extensionNames().join("\n  ") || "(none)"}`);
console.log(`workhub: excluded: ${EXCLUDED_EXTENSIONS.map((e) => e.name).join(", ")}`);
console.log(`workhub: model ${sessionHost.session.model?.provider}/${sessionHost.session.model?.id}`);
console.log(`workhub: session ${sessionHost.session.sessionFile ?? "(in-memory)"}`);

// Set by the supervisor's idle-gated restart: new prompts are refused until the host exits.
let draining = false;
const server = await startHostServer({ sessionHost, bus, port: CHAT_PORT, isDraining: () => draining });
console.log(`workhub: chat on ${server.url}`);
// Canvas writes its token file at startup; the link carries it so it can be opened directly.
const canvasTokenFile = path.join(process.env.PI_CANVAS_DIR!, "token");
const canvasToken = fs.existsSync(canvasTokenFile) ? fs.readFileSync(canvasTokenFile, "utf8").trim() : "";
console.log(
	`workhub: canvas on http://127.0.0.1:${process.env.PI_CANVAS_PORT}/${canvasToken ? `?t=${canvasToken}` : ` (no token file at ${canvasTokenFile})`}`,
);

// Open Workhub as a chromeless app window (Chrome/Edge --app) through the canvas extension's own
// /api/popout, the same path canvas_open uses. --no-open or WORKHUB_NO_OPEN=1 skips it.
if (canvasToken && !process.argv.includes("--no-open") && process.env.WORKHUB_NO_OPEN !== "1") {
	const origin = `http://127.0.0.1:${process.env.PI_CANVAS_PORT}`;
	try {
		const res = await fetch(`${origin}/api/popout`, {
			method: "POST",
			headers: { "X-Canvas-Token": canvasToken, "Content-Type": "application/json", Origin: origin },
			body: JSON.stringify({ pane: "hub" }),
		});
		const data = (await res.json()) as { ok?: boolean; launcher?: string };
		console.log(data.ok ? `workhub: opened app window (${data.launcher})` : `workhub: no app window (${res.status})`);
	} catch (err) {
		console.log(`workhub: no app window (${err instanceof Error ? err.message : String(err)})`);
	}
}

// Under the supervisor (src/supervisor, IPC channel from fork): report the live session file so a
// restart reopens it, wait for idle on "drain", and exit cleanly on "shutdown".
if (process.send) {
	// The canvas extension logs a failed bind and carries on; supervised, a host without its canvas
	// exits instead, so the supervisor's backoff retries it. Canvas answers a tokenless request with 401.
	const canvasUp = await fetch(`http://127.0.0.1:${process.env.PI_CANVAS_PORT}/`, { signal: AbortSignal.timeout(5000) })
		.then((r) => r.status === 401)
		.catch(() => false);
	if (!canvasUp) {
		console.error(`workhub: canvas is not answering on ${process.env.PI_CANVAS_PORT}; exiting`);
		process.exit(1);
	}
	const report = (type: string) => process.send?.({ type, sessionFile: sessionHost.session.sessionFile });
	sessionHost.onSessionChanged(() => report("session"));
	process.on("message", async (msg: { type?: string }) => {
		if (msg?.type === "drain") {
			draining = true;
			// A follow-up or steer can start another run right after waitForIdle resolves.
			while (!sessionHost.session.isIdle) await sessionHost.session.waitForIdle();
			report("drained");
		} else if (msg?.type === "shutdown") {
			await shutdown();
		}
	});
	process.on("disconnect", () => void shutdown());
	report("ready");
}

let shuttingDown = false;
async function shutdown() {
	if (shuttingDown) return;
	shuttingDown = true;
	console.log("workhub: shutting down");
	await server.close();
	await sessionHost.runtime.dispose();
	process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
