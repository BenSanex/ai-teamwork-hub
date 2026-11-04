// Extensions the workhub host does not load. setup-agent-dir leaves them out of the agent dir it
// builds, and the host filters them again at load time in case someone copies one in by hand.
//
// No extension is excluded by default. Add names via WORKHUB_EXCLUDE_EXTENSIONS (comma-separated)
// or by listing them (one per line, '#' comments allowed) in <agentDir>/excluded-extensions.txt,
// where agentDir is PI_CODING_AGENT_DIR, then WORKHUB_AGENT_DIR, then ~/.workhub/agent.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

function agentDir(): string {
	return process.env.PI_CODING_AGENT_DIR ?? process.env.WORKHUB_AGENT_DIR ?? path.join(os.homedir(), ".workhub", "agent");
}

function namesFromEnv(): string[] {
	const raw = process.env.WORKHUB_EXCLUDE_EXTENSIONS;
	if (!raw) return [];
	return raw
		.split(",")
		.map((n) => n.trim())
		.filter(Boolean);
}

function namesFromFile(): string[] {
	const file = path.join(agentDir(), "excluded-extensions.txt");
	let text: string;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch {
		return [];
	}
	return text
		.split(/\r?\n/)
		.map((line) => line.replace(/#.*$/, "").trim())
		.filter(Boolean);
}

export const EXCLUDED_EXTENSIONS: { name: string; reason: string }[] = [...new Set([...namesFromEnv(), ...namesFromFile()])].map(
	(name) => ({ name, reason: "configured" }),
);

// Telegram is copied into the agent dir but only loads with WORKHUB_TELEGRAM=1: a bot allows one
// poller, so it stays off unless this host owns the bot.
export const TELEGRAM_ON = process.env.WORKHUB_TELEGRAM === "1";
if (!TELEGRAM_ON && !EXCLUDED_EXTENSIONS.some((e) => e.name === "telegram")) EXCLUDED_EXTENSIONS.push({ name: "telegram", reason: "set WORKHUB_TELEGRAM=1 to load it" });
// Excluded from loading, but still copied by setup-agent-dir so turning it on is a flag flip.
export const COPY_ANYWAY = new Set(["telegram"]);

export function extensionName(entryPath: string): string {
	const parts = entryPath.replace(/\\/g, "/").split("/");
	const i = parts.lastIndexOf("extensions");
	const top = i >= 0 && i + 1 < parts.length ? parts[i + 1] : parts[parts.length - 1];
	return top.replace(/\.(ts|js|mjs)$/, "");
}

export function isExcluded(entryPath: string): boolean {
	const name = extensionName(entryPath);
	return EXCLUDED_EXTENSIONS.some((e) => e.name === name);
}
