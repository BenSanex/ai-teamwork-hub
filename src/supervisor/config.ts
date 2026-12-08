// Shared with ../cli.ts so a CLI invoked separately resolves the same ports and agent dir as
// the running supervisor.
import * as fs from "node:fs";
import * as net from "node:net";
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

export function accessSecretFile(agentDir: string): string {
	return path.join(supervisorDir(agentDir), "access-secret");
}

export function sessionsFile(agentDir: string): string {
	return path.join(supervisorDir(agentDir), "sessions.json");
}

/** Per-start token that lets the local CLI use the admin routes on the loopback listener. */
export function adminTokenFile(agentDir: string): string {
	return path.join(supervisorDir(agentDir), "admin-token");
}

export interface RemoteConfig {
	/** Address the HTTPS listener binds: a single IP literal, never a wildcard. */
	bind: string;
	port: number;
	/** Extra names accepted in Host/Origin besides the bind address. */
	hostnames: string[];
	tlsCertFile: string;
	tlsKeyFile: string;
	secretFile: string;
	sessionsFile: string;
}

/** `host:port` as it appears in a Host header (IPv6 literals are bracketed). */
export function hostPort(host: string, port: number): string {
	return net.isIP(host) === 6 ? `[${host}]:${port}` : `${host}:${port}`;
}

function isWildcard(addr: string): boolean {
	return addr === "0.0.0.0" || (net.isIP(addr) === 6 && /^[0:]+$/.test(addr.split("%")[0]));
}

function readableFile(file: string | undefined, what: string, bind: string): string {
	if (!file) throw new Error(`refusing to start: WORKHUB_BIND=${bind} needs WORKHUB_TLS_CERT and WORKHUB_TLS_KEY (${what} is not set)`);
	try {
		fs.accessSync(file, fs.constants.R_OK);
		if (!fs.statSync(file).isFile()) throw new Error("not a file");
	} catch {
		throw new Error(`refusing to start: ${what} ${file} does not exist or is not readable`);
	}
	return path.resolve(file);
}

/** Null in local mode (loopback HTTP only). Only main.ts calls it, so the CLI never hits its throws. */
export function loadRemoteConfig(env: NodeJS.ProcessEnv = process.env, publicPort: number, agentDir: string): RemoteConfig | null {
	const bind = env.WORKHUB_BIND?.trim() ?? "";
	if (bind === "" || bind === "127.0.0.1") return null;
	if (net.isIP(bind) === 0) throw new Error(`refusing to start: WORKHUB_BIND=${bind} is not a single IP address`);
	if (isWildcard(bind)) throw new Error(`refusing to start: WORKHUB_BIND=${bind} is a wildcard address; bind one specific IP`);
	const tlsCertFile = readableFile(env.WORKHUB_TLS_CERT, "WORKHUB_TLS_CERT", bind);
	const tlsKeyFile = readableFile(env.WORKHUB_TLS_KEY, "WORKHUB_TLS_KEY", bind);
	const hostnames = (env.WORKHUB_PUBLIC_HOSTNAMES ?? "")
		.split(",")
		.map((h) => h.trim().toLowerCase())
		.filter((h) => h !== "");
	for (const h of hostnames) {
		if (!/^[a-z0-9.-]+$/.test(h)) throw new Error(`refusing to start: WORKHUB_PUBLIC_HOSTNAMES entry "${h}" is not a valid host name`);
	}
	return { bind, port: publicPort, hostnames, tlsCertFile, tlsKeyFile, secretFile: accessSecretFile(agentDir), sessionsFile: sessionsFile(agentDir) };
}
