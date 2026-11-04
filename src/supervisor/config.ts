// Shared with ../cli.ts so a CLI invoked separately resolves the same ports, agent dir and
// token path as the running supervisor.
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const LIVE_AGENT_DIR = path.join(os.homedir(), ".pi", "agent");

function parsePort(value: string | undefined, fallback: number): number {
	const n = Number(value);
	return Number.isInteger(n) && n > 0 && n < 65536 ? n : fallback;
}

function flagValue(args: string[], name: string): string | undefined {
	const idx = args.indexOf(name);
	if (idx === -1 || idx === args.length - 1) return undefined;
	return args[idx + 1];
}

export interface SupervisorConfig {
	publicPort: number;
	canvasPort: number;
	chatPort: number;
	agentDir: string;
	childCwd: string;
	repoDir: string;
	noOpen: boolean;
}

export function loadConfig(argv: string[] = process.argv.slice(2)): SupervisorConfig {
	const publicPort = parsePort(flagValue(argv, "--port") ?? process.env.WORKHUB_PORT, 7788);
	const canvasPort = parsePort(process.env.PI_CANVAS_PORT, 7789);
	const chatPort = parsePort(process.env.WORKHUB_CHAT_PORT, 7791);
	const agentDir = path.resolve(process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".workhub", "agent"));
	if (agentDir.toLowerCase() === path.resolve(LIVE_AGENT_DIR).toLowerCase()) {
		throw new Error(`PI_CODING_AGENT_DIR points at the terminal pi's ${LIVE_AGENT_DIR}; refusing to start`);
	}
	if (publicPort === canvasPort || publicPort === chatPort) {
		throw new Error(`public port ${publicPort} collides with a child port (canvas ${canvasPort}, chat ${chatPort})`);
	}
	const childCwd = process.env.WORKHUB_CWD ?? process.cwd();
	const noOpen = argv.includes("--no-open") || process.env.WORKHUB_NO_OPEN === "1";
	return { publicPort, canvasPort, chatPort, agentDir, childCwd, repoDir: REPO_DIR, noOpen };
}

export function supervisorDir(agentDir: string): string {
	return path.join(agentDir, "workhub");
}

export function lockFile(agentDir: string): string {
	return path.join(supervisorDir(agentDir), "supervisor.lock");
}

export function stateFile(agentDir: string): string {
	return path.join(supervisorDir(agentDir), "state.json");
}

export function logsDir(agentDir: string): string {
	return path.join(supervisorDir(agentDir), "logs");
}

export function logFile(agentDir: string): string {
	return path.join(logsDir(agentDir), "workhub.log");
}

export function canvasTokenFile(agentDir: string): string {
	return path.join(agentDir, "canvas", "token");
}
