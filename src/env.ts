// Imported first by host.ts: pi's getAgentDir() and the copied extensions read these at
// import/load time, so they must be set before anything from pi-coding-agent loads.
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const repoDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const liveAgentDir = path.join(os.homedir(), ".pi", "agent");

function setDefault(name: string, value: string): void {
	if (!process.env[name]) process.env[name] = value;
}

// The host is always a root session. Started from inside a pi run, it would otherwise inherit
// that run's depth, run id and session vars and act as a child of the terminal pi's tree.
for (const name of Object.keys(process.env)) {
	if (/^PI_(SUBAGENT_|SESSION_)/.test(name) || ["PI_MODEL", "PI_PROVIDER", "PI_REASONING_LEVEL"].includes(name)) {
		delete process.env[name];
	}
}

setDefault("PI_CODING_AGENT_DIR", path.join(os.homedir(), ".workhub", "agent"));
const agentDir = path.resolve(process.env.PI_CODING_AGENT_DIR!);
if (agentDir.toLowerCase() === path.resolve(liveAgentDir).toLowerCase()) {
	throw new Error(`PI_CODING_AGENT_DIR points at the terminal pi's ${liveAgentDir}; refusing to start`);
}

export const CHAT_PORT = Number(process.env.WORKHUB_CHAT_PORT ?? 7791);
export const CANVAS_PORT = Number(process.env.PI_CANVAS_PORT ?? 7789);
for (const p of [CHAT_PORT, CANVAS_PORT]) {
	if (p === 7788 || p === 7790) throw new Error(`port ${p} belongs to the terminal pi; refusing to start`);
}

setDefault("PI_CANVAS_PORT", String(CANVAS_PORT));
setDefault("PI_CANVAS_DIR", path.join(agentDir, "canvas"));
setDefault("PI_CANVAS_SEED", path.join(agentDir, "workstreams.md"));
setDefault("PI_CANVAS_WORKSTREAMS", path.join(agentDir, "workstreams.md"));
// The canvas page's CSP and chat drawer point at this host's chat port; the chat server's
// CORS allow-list points back at the canvas origin.
setDefault("CANVAS_HOST_PORT_HINT", String(CHAT_PORT));
setDefault("CANVAS_ORIGIN_PORT", String(CANVAS_PORT));
setDefault(
	"PI_SUBAGENT_PI_CLI",
	path.join(repoDir, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js"),
);

export const AGENT_DIR = agentDir;
