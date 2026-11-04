// Kills orphaned descendants of a crashed/stopped host child. One PowerShell call lists the
// whole process table (Win32_Process has no "list children" filter), we walk it ourselves.
// Once an intermediate process dies its children only carry a dead parent pid, so the walk at
// exit alone misses grandchildren (bash -> ping); the tracker snapshots the tree while the host
// runs and the sweep starts from every process it has seen as well.
import { execFile } from "node:child_process";

interface ProcInfo {
	pid: number;
	ppid: number;
	name: string;
	created: number;
}

const SNAPSHOT_MS = 20_000;
// CreationDate and Date.now() come from different clocks; tolerate a little skew.
const CLOCK_SLACK_MS = 2000;

function parseCreationDate(raw: unknown): number {
	if (typeof raw === "number") return raw;
	if (typeof raw === "string") {
		const m = /\/Date\((\d+)\)\//.exec(raw);
		if (m) return Number(m[1]);
		const t = Date.parse(raw);
		if (!Number.isNaN(t)) return t;
	}
	return 0;
}

function listProcesses(): Promise<ProcInfo[]> {
	return new Promise((resolve, reject) => {
		execFile(
			"powershell",
			[
				"-NoProfile",
				"-NonInteractive",
				"-Command",
				"Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate,Name | Select-Object ProcessId,ParentProcessId,CreationDate,Name | ConvertTo-Json -Compress",
			],
			{ windowsHide: true, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
			(err, out) => {
				if (err) return reject(err);
				let parsed: unknown;
				try {
					parsed = JSON.parse(out);
				} catch {
					return resolve([]);
				}
				const rows = Array.isArray(parsed) ? parsed : [parsed];
				resolve(
					rows
						.filter((r): r is Record<string, unknown> => typeof r === "object" && r !== null)
						.map((r) => ({
							pid: Number(r.ProcessId),
							ppid: Number(r.ParentProcessId),
							name: String(r.Name ?? ""),
							created: parseCreationDate(r.CreationDate),
						})),
				);
			},
		);
	});
}

function killPid(pid: number): Promise<void> {
	return new Promise((resolve) => {
		execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => resolve());
	});
}

// The canvas extension spawns an --app browser from the host; if it's the first Chrome/Edge
// window, killing it closes the user's whole browser. Leave it and its subtree alone.
const PROTECTED_NAMES = new Set(["chrome.exe", "msedge.exe"]);

/** Descendants of rootPid created after the root started (pid-reuse guard), also reached through
 * previously seen processes (known: pid -> creation time) whose parent has since died. */
function descendants(procs: ProcInfo[], rootPid: number, startedAt: number, known: Map<number, number>): ProcInfo[] {
	const cutoff = startedAt - CLOCK_SLACK_MS;
	const byPpid = new Map<number, ProcInfo[]>();
	for (const p of procs) {
		if (!byPpid.has(p.ppid)) byPpid.set(p.ppid, []);
		byPpid.get(p.ppid)!.push(p);
	}
	const found = new Map<number, ProcInfo>();
	const visit = (pid: number): void => {
		for (const child of byPpid.get(pid) ?? []) {
			if (found.has(child.pid) || child.pid === process.pid || child.created < cutoff) continue;
			if (PROTECTED_NAMES.has(child.name.toLowerCase())) continue;
			found.set(child.pid, child);
			visit(child.pid);
		}
	};
	// A live process at rootPid created before cutoff means the pid was reused by something
	// unrelated; skip it. If it is simply gone (dead root), its children still carry rootPid as
	// their ppid and the creation-time filter above keeps the walk honest.
	const rootProc = procs.find((p) => p.pid === rootPid);
	const rootPidReused = rootProc !== undefined && rootProc.created < cutoff;
	if (!rootPidReused) visit(rootPid);
	for (const [pid, created] of known) {
		const live = procs.find((p) => p.pid === pid && p.created === created);
		if (!live || PROTECTED_NAMES.has(live.name.toLowerCase())) continue;
		if (!found.has(pid)) found.set(pid, live);
		visit(pid);
	}
	return [...found.values()];
}

export class ProcessTracker {
	private known = new Map<number, number>();
	private timer: NodeJS.Timeout | null = null;
	private rootPid = 0;
	private startedAt = 0;
	private readonly log: (text: string) => void;

	constructor(log: (text: string) => void) {
		this.log = log;
	}

	/** Starts snapshotting the descendants of a freshly started host. */
	track(rootPid: number, startedAt: number): void {
		this.stopTracking();
		this.known.clear();
		this.rootPid = rootPid;
		this.startedAt = startedAt;
		this.timer = setInterval(() => void this.snapshot(), SNAPSHOT_MS);
		this.timer.unref();
	}

	private stopTracking(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = null;
	}

	private async snapshot(): Promise<void> {
		try {
			for (const p of descendants(await listProcesses(), this.rootPid, this.startedAt, this.known)) this.known.set(p.pid, p.created);
		} catch {
			// next snapshot will try again
		}
	}

	/** After the host exited: kill whatever it left behind. Never touches the supervisor's own pid. */
	async killOrphans(): Promise<void> {
		this.stopTracking();
		if (this.rootPid <= 0) return;
		let procs: ProcInfo[];
		try {
			procs = await listProcesses();
		} catch (err) {
			this.log(`orphan sweep failed: ${err instanceof Error ? err.message : String(err)}`);
			return;
		}
		if (procs.some((p) => p.created === 0)) {
			this.log("orphan sweep: some process rows had an unparseable CreationDate; treated as not part of this generation");
		}
		const orphans = descendants(procs, this.rootPid, this.startedAt, this.known);
		const root = procs.find((p) => p.pid === this.rootPid && p.created >= this.startedAt - CLOCK_SLACK_MS);
		if (root) orphans.unshift(root);
		for (const p of orphans) {
			await killPid(p.pid);
			this.log(`killed orphan ${p.name} (pid ${p.pid})`);
		}
		this.log(`orphan sweep: ${orphans.length} killed`);
		this.known.clear();
		this.rootPid = 0;
	}
}
