/**
 * Snapshot.agents: a live view of currently-running (and just-finished) subagent runs.
 *
 * Read-only against extensions/subagent's run-record registry (<agent dir>/subagent-runs/*.json) -
 * this module never writes a run record. Computed fresh on every call and never persisted to
 * canvas's database; see state.ts's snapshot(), which calls readAgents() each time rather
 * than storing the result on Data.
 *
 * Deliberately does not import extensions/subagent/sessions.ts: that module pulls in
 * @earendil-works/pi-coding-agent (for getAgentDir), which only resolves inside pi's own jiti
 * extension loader. canvas/state.ts (and therefore this module) is also loaded by the plain-node
 * test harness (see test/harness.ts's own header comment), so the handful of helpers actually
 * needed - the agent dir env var, a run record's shape, and the pid liveness check - are
 * reimplemented minimally here instead, the same split extensions/watchdog/pure.ts uses for the
 * same reason.
 *
 * Liveness staleness (stalled) reuses extensions/watchdog's own per-run progress clock via the
 * same globalThis Symbol.for registry pattern sessions.ts's ROOT_ID and extensions/subagent's
 * tree monitor use - no import cycle, no hard dependency either way.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { STALL_THRESHOLD_MS } from "../watchdog/pure.ts";

export type AgentStatus = "running" | "lost" | "done" | "failed" | "interrupted";

export interface AgentInfo {
	/** The run's sessionId, used to watch its live transcript via the chat host's /api/agents/* endpoints. */
	id: string;
	sessionName: string;
	agent: string;
	label: string;
	status: AgentStatus;
	tier: "lead" | "worker";
	/** Parent run's sessionName, or null for a root dispatch or a run whose lead has already aged out of the feed. */
	parent: string | null;
	startedAt: string;
	lastActivityAt: string | null;
	model: string | null;
	stalled?: boolean;
}

/** The run record shape this module actually reads. A subset of extensions/subagent's SubagentRun. */
interface RunRecord {
	sessionId: string;
	sessionName: string;
	agent: string;
	tier: "lead" | "worker";
	label: string;
	startedAt: string;
	status: "running" | "done" | "failed" | "interrupted";
	finishedAt?: string;
	parentRunId: string | null;
	runner?: "spawned" | "durable";
	model?: string;
	pid?: number;
	lastActivityAt?: string;
}

/** How long a finished run still shows (dimmed, with its final status) before it drops out of the feed. */
export const AGENT_RECENT_FINISHED_MS = 10 * 60 * 1000;

/** Same env var extensions/subagent keys off (PI_CODING_AGENT_DIR); also used by state.ts and server.ts. */
export function agentDir(): string {
	const fromEnv = process.env.PI_CODING_AGENT_DIR;
	if (fromEnv && fromEnv.trim()) {
		if (fromEnv === "~") return os.homedir();
		if (fromEnv.startsWith("~/")) return os.homedir() + fromEnv.slice(1);
		return fromEnv;
	}
	return path.join(os.homedir(), ".pi", "agent");
}

function runsDir(): string {
	return path.join(agentDir(), "subagent-runs");
}

/** All recorded runs. Best-effort: a half-written or unparseable file is skipped, never thrown. */
function listRunRecords(limit: number): RunRecord[] {
	let entries: string[];
	try {
		entries = fs.readdirSync(runsDir()).filter((f) => f.endsWith(".json"));
	} catch {
		return [];
	}
	const runs: RunRecord[] = [];
	// Only recently touched records can be running or recently finished; skipping the rest keeps a
	// poll to a few ms instead of parsing every record ever written. A long-running lead's record
	// is rewritten on progress, and 24h is far beyond the 10-minute finished window.
	const cutoff = Date.now() - 24 * 60 * 60 * 1000;
	for (const entry of entries) {
		try {
			const full = path.join(runsDir(), entry);
			if (fs.statSync(full).mtimeMs < cutoff) continue;
			runs.push(JSON.parse(fs.readFileSync(full, "utf-8")) as RunRecord);
		} catch {
			// a half-written file from a concurrent writer is skipped rather than failing the whole listing
		}
	}
	return runs.slice(0, limit);
}

/** Whether pid still names a live process, cross-platform. Same check extensions/subagent's
 *  isProcessAlive uses: process.kill(pid, 0) sends no signal on any platform, it only asks the OS
 *  whether the pid is openable. EPERM means the pid exists but is owned by someone else - still alive. */
function isProcessAlive(pid: number | undefined): boolean {
	if (pid === undefined) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException)?.code === "EPERM";
	}
}

const WATCHDOG_STATE_KEY = Symbol.for("watchdog.run-state");

/** Best-effort read of watchdog's per-run progress clock. Returns undefined if watchdog has not
 *  loaded or has not ticked for this run yet - callers fall back to the run's own startedAt. */
function watchdogLastProgressMs(sessionId: string): number | undefined {
	try {
		const stateMap = (globalThis as any)[WATCHDOG_STATE_KEY] as Map<string, { lastProgressMs: number }> | undefined;
		return stateMap?.get(sessionId)?.lastProgressMs;
	} catch {
		return undefined;
	}
}

function isStalled(run: RunRecord, nowMs: number): boolean {
	if (run.status !== "running" || run.runner === "durable") return false;
	const lastProgressMs = watchdogLastProgressMs(run.sessionId) ?? Date.parse(run.startedAt);
	return Number.isFinite(lastProgressMs) && nowMs - lastProgressMs >= STALL_THRESHOLD_MS;
}

/** A "running" record whose OS process has died is shown as lost, never as running - the same
 *  check extensions/watchdog uses to notice a dead process before the next restart recovery pass. */
function effectiveStatus(run: RunRecord): AgentStatus {
	if (run.status !== "running") return run.status;
	if (run.runner === "durable") return "running"; // no OS child process of its own to check
	if (run.pid !== undefined && !isProcessAlive(run.pid)) return "lost";
	return "running";
}

/**
 * Pure mapping from run records to the agents feed: anything still going (or lost), plus anything
 * that finished within AGENT_RECENT_FINISHED_MS, so a dispatch that just landed does not vanish
 * from the dashboard the instant it settles. No I/O beyond the pid liveness check implied by the
 * records already having been read by the caller.
 */
export function computeAgents(runs: RunRecord[], nowMs = Date.now()): AgentInfo[] {
	const byId = new Map(runs.map((r) => [r.sessionId, r]));
	const out: AgentInfo[] = [];
	for (const run of runs) {
		const status = effectiveStatus(run);
		if (status !== "running" && status !== "lost") {
			const finishedMs = run.finishedAt ? Date.parse(run.finishedAt) : Number.NaN;
			if (!Number.isFinite(finishedMs) || nowMs - finishedMs >= AGENT_RECENT_FINISHED_MS) continue;
		}
		const parentRun = run.parentRunId ? byId.get(run.parentRunId) : undefined;
		out.push({
			id: run.sessionId,
			sessionName: run.sessionName,
			agent: run.agent,
			label: run.label,
			status,
			tier: run.tier,
			parent: parentRun ? parentRun.sessionName : null,
			startedAt: run.startedAt,
			lastActivityAt: run.lastActivityAt ?? null,
			model: run.model ?? null,
			stalled: status === "running" ? isStalled(run, nowMs) : false,
		});
	}
	out.sort((a, b) => (a.startedAt < b.startedAt ? -1 : 1));
	return out;
}

/** Reads the run registry and maps it through computeAgents. The only disk I/O in this module -
 *  tests exercise computeAgents directly, or point PI_CODING_AGENT_DIR at a temp dir for this. */
export function readAgents(limit = 500, nowMs = Date.now()): AgentInfo[] {
	return computeAgents(listRunRecords(limit), nowMs);
}
