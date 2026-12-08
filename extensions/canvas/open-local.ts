/**
 * Opens a local file or folder path on this machine (never executes it), gated to a small
 * set of allowed roots: the home folder plus WORKHUB_OPEN_ROOTS. Used by POST /api/open's {path} form, alongside the existing {url}
 * form that hands http(s) links to the default browser.
 *
 * Duplicated (not imported) from src/open-local.ts: this extension is kept free of imports
 * from src/ so it keeps loading under both pi's jiti extension loader and the plain-node test
 * harness (see this directory's agents.ts header comment for the same reasoning about
 * agentDir()).
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// Read on every call, never cached, so a test can set WORKHUB_OPEN_ROOTS. Relative entries, bare
// drive or filesystem roots and bare UNC servers are skipped: a typo must not widen the gate.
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

function spawnDetached(cmd: string, args: string[]): void {
	const child = spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: true });
	child.on("error", () => {});
	child.unref();
}

/** Resolves, root-checks and existence-checks `input`, then opens it without ever executing it. */
export function openLocalPath(input: unknown): OpenLocalResult {
	if (typeof input !== "string" || !input.trim()) return { ok: false, status: 400, error: "bad request" };
	const resolved = path.resolve(expandHome(input.trim()));
	const allowed = getAllowedRoots().some((root) => isUnderRoot(resolved, root));
	if (!allowed) return { ok: false, status: 403, error: "path not allowed" };
	let st: fs.Stats;
	try {
		st = fs.statSync(resolved);
	} catch {
		return { ok: false, status: 404, error: "not found" };
	}
	if (st.isDirectory()) {
		spawnDetached("explorer.exe", [resolved]);
		return { ok: true, status: 200 };
	}
	// Every file is revealed in Explorer (selected, never run). The user's PC has no default handler for
	// several of these types, and the shell's open verb then did nothing at all.
	spawnDetached("explorer.exe", [`/select,${resolved}`]);
	return { ok: true, status: 200 };
}
