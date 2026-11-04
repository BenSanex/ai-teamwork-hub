/**
 * Opens a local file or folder path on this machine (never executes it), gated to a small
 * set of allowed roots: the home directory, plus any roots listed in WORKHUB_OPEN_ROOTS
 * (path.delimiter-separated, e.g. ";" on Windows; UNC roots like \\server\share work too).
 * Used by POST /api/open's {path} form, alongside the existing {url} form that hands http(s)
 * links to the default browser.
 *
 * Duplicated (not imported) in extensions/canvas/open-local.ts: the canvas extension is kept
 * free of imports from src/ so it keeps loading under both pi's jiti extension loader and the
 * plain-node test harness (see extensions/canvas/agents.ts's header comment for the same
 * reasoning about agentDir()).
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// Extensions that open directly via the shell's default handler, same as a URL. Deliberately
// excludes anything with a script/executable default handler (.js opens via Windows Script
// Host by default, not a text editor) - those fall through to the Explorer /select fallback
// below instead, which never runs anything.
const SAFE_OPEN_EXTENSIONS = new Set([
	".md", ".txt", ".log", ".json", ".jsonl", ".png", ".jpg", ".jpeg", ".gif", ".pdf",
	".csv", ".html", ".xml", ".yml", ".yaml", ".ini", ".config",
]);

export interface OpenLocalResult {
	ok: boolean;
	status: number;
	error?: string;
}

function expandHome(input: string): string {
	if (input === "~") return os.homedir();
	if (input.startsWith("~/") || input.startsWith("~\\")) return path.join(os.homedir(), input.slice(2));
	return input;
}

function isUnderRoot(resolved: string, root: string): boolean {
	const a = resolved.toLowerCase();
	const b = root.toLowerCase().replace(/[\\/]+$/, "");
	return a === b || a.startsWith(b + path.sep);
}

/** Read on every call, never cached, so a test can set WORKHUB_OPEN_ROOTS. Relative entries, bare drive or filesystem roots and bare UNC servers are skipped: a typo must not widen the gate. */
function getAllowedRoots(): string[] {
	const roots = [os.homedir()];
	for (const raw of (process.env.WORKHUB_OPEN_ROOTS ?? "").split(path.delimiter)) {
		const trimmed = raw.trim();
		if (!trimmed || !path.isAbsolute(trimmed)) continue;
		const root = path.resolve(trimmed);
		if (!/^([a-z]:)?[\\/]*$/i.test(root) && !/^[\\/]{2}[^\\/]+[\\/]*$/.test(root)) roots.push(root);
	}
	return roots;
}

function spawnDetached(cmd: string, args: string[]): void {
	const child = spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: true });
	child.on("error", () => {});
	child.unref();
}

/** Resolves, root-checks and existence-checks `input`, then opens it without ever executing it. */
export function openLocalPath(input: unknown): OpenLocalResult {
	if (typeof input !== "string" || !input.trim()) return { ok: false, status: 400, error: "bad request" };
	// Explorer and url.dll are the only openers that never execute the target.
	if (process.platform !== "win32") return { ok: false, status: 501, error: "opening local paths is Windows-only" };
	const lexical = path.resolve(expandHome(input.trim()));
	const roots = getAllowedRoots();
	if (!roots.some((root) => isUnderRoot(lexical, root))) return { ok: false, status: 403, error: "path not allowed" };
	let resolved: string;
	let st: fs.Stats;
	try {
		resolved = fs.realpathSync.native(lexical);
		st = fs.statSync(resolved);
	} catch {
		return { ok: false, status: 404, error: "not found" };
	}
	// A junction or symlink under an allowed root must not reach outside every root.
	const realRoots = roots.map((root) => {
		try {
			return fs.realpathSync.native(root);
		} catch {
			return root;
		}
	});
	if (!realRoots.some((root) => isUnderRoot(resolved, root))) return { ok: false, status: 403, error: "path not allowed" };
	if (st.isDirectory()) {
		spawnDetached("explorer.exe", [resolved]);
		return { ok: true, status: 200 };
	}
	const ext = path.extname(resolved).toLowerCase();
	if (SAFE_OPEN_EXTENSIONS.has(ext)) {
		// rundll32 url.dll takes the path as one argv entry; no shell, so nothing in it is interpreted.
		spawnDetached("rundll32.exe", ["url.dll,FileProtocolHandler", resolved]);
	} else {
		// Unknown/unsafe extension: never hand it to the shell's "open" verb. Reveal it in
		// Explorer instead, which runs nothing.
		spawnDetached("explorer.exe", [`/select,${resolved}`]);
	}
	return { ok: true, status: 200 };
}
