/**
 * Watchdog: polls every "running" run in this root session's own tree every ~2 minutes and
 * alerts the chief of staff once if a run goes 15+ minutes with no progress, or its process
 * has died outright while its record still says running.
 *
 * Root session only (depth 0), and only when there is a UI to post the alert into - a headless
 * `pi -p` run has nothing to receive it and no business keeping a timer alive.
 *
 * Progress signal:
 *   - a process run (runner default "spawned"): its own session transcript's mtime/last tool
 *     call (lastSessionActivity, read from the .jsonl file - the same source restart recovery
 *     already uses).
 *   - a durable run: the latest task/entry for its conversation in durable/runs.sqlite, opened
 *     read-only (see pure.ts's durableProgress). Never written to.
 *
 * A run can declare an expected quiet period with the `expect_wait` tool (extensions/subagent
 * and extensions/durable-subagent both register it); the watchdog skips the stall check for
 * that run until the declared deadline passes.
 *
 * Delivery is the same mailbox postNote()/watchMailbox() channel extensions/subagent's
 * background-result delivery uses (kind: "watchdog"), so it survives a /reload of the root
 * session the same way. If the canvas extension is loaded, the alert is also posted to its
 * feed via a shared globalThis registry (Symbol.for) - no import of extensions/canvas, no
 * hard dependency, a no-op if canvas never registered.
 *
 * The decision logic and sqlite reading are pure.ts, with no pi-coding-agent dependency, so
 * they are unit-testable with plain node (see test/unit.ts).
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { postNote, type MailboxNote } from "../subagent/mailbox.ts";
import { isProcessAlive, isProcessAliveBySessionId, lastSessionActivity, listTreeRuns, type SubagentRun } from "../subagent/sessions.ts";
import { durableProgress, evaluateRun, seedState, TOOL_CALL_MAX_LEN, type ProgressInfo, type WatchState } from "./pure.ts";

const DEPTH_ENV_VAR = "PI_SUBAGENT_DEPTH";
function getCurrentDepth(): number {
	const parsed = Number.parseInt(process.env[DEPTH_ENV_VAR] ?? "0", 10);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

const CHECK_INTERVAL_MS = 2 * 60 * 1000;

// Survives /reload (this module is re-evaluated then): a plain module-level Map would forget
// every run's arm/alert state and could re-fire the same alert right after a reload.
const STATE_KEY = Symbol.for("watchdog.run-state");
const runState: Map<string, WatchState> = ((globalThis as any)[STATE_KEY] ??= new Map());
const TIMER_KEY = Symbol.for("watchdog.timer");

/** Shared registry extensions/canvas populates when it loads (Symbol.for, no import either way). */
function postToCanvasFeed(text: string, ticket?: string): void {
	try {
		const fn = (globalThis as any)[Symbol.for("canvas.post-feed")];
		if (typeof fn === "function") fn(text, ticket);
	} catch {
		// canvas not loaded, or its feed call failed - the mailbox alert still lands regardless
	}
}

const TICKET_RE = /^[A-Z][A-Z0-9]*-\d+$/;

function deliverAlert(run: SubagentRun, text: string): void {
	const note: MailboxNote = {
		runId: run.sessionId,
		sessionName: run.sessionName,
		label: run.label,
		message: text,
		createdAt: new Date().toISOString(),
		kind: "watchdog",
	};
	postNote(note);
	postToCanvasFeed(text, TICKET_RE.test(run.label) ? run.label : undefined);
}

function progressFor(run: SubagentRun): ProgressInfo {
	if (run.runner === "durable") {
		const conversationId = Number(run.sessionId);
		if (!Number.isFinite(conversationId)) return {};
		return durableProgress(run.sessionDir, conversationId);
	}
	return lastSessionActivity(run.sessionDir, run.sessionId, TOOL_CALL_MAX_LEN);
}

/** True when a process run's OS process (or, lacking a recorded pid, its session id on some
 *  process's command line) is confirmed gone. A durable run has no OS child process of its own
 *  to check here - its host pi process dying is a different failure, already covered by restart
 *  recovery's own notice, not this check. "unverified" is never treated as dead. */
function isConfirmedDead(run: SubagentRun): boolean {
	if (run.runner === "durable") return false;
	if (run.pid !== undefined) return !isProcessAlive(run.pid);
	return isProcessAliveBySessionId(run.sessionId) === "dead";
}

function checkOneRun(run: SubagentRun): void {
	const state = runState.get(run.sessionId) ?? seedState(run);
	const { lastActivityAt, lastToolCall } = progressFor(run);

	const result = evaluateRun({
		run,
		state,
		isDead: isConfirmedDead(run),
		lastActivityAt,
		lastToolCall,
		now: Date.now(),
	});

	runState.set(run.sessionId, result.state);
	if (result.alertText) deliverAlert(run, result.alertText);
}

function checkAllRuns(): void {
	const runs = listTreeRuns(500).filter((r) => r.status === "running");
	const liveIds = new Set(runs.map((r) => r.sessionId));
	for (const id of [...runState.keys()]) if (!liveIds.has(id)) runState.delete(id);
	for (const run of runs) {
		try {
			checkOneRun(run);
		} catch {
			// one bad record must not stop the rest of the sweep
		}
	}
}

export default function (pi: ExtensionAPI) {
	if (getCurrentDepth() > 0) return;

	pi.on("session_start", async (_event, ctx) => {
		if (!ctx.hasUI) return;
		if ((globalThis as any)[TIMER_KEY]) return; // already armed earlier this process (e.g. a prior /reload)
		const timer = setInterval(checkAllRuns, CHECK_INTERVAL_MS);
		timer.unref?.();
		(globalThis as any)[TIMER_KEY] = timer;
	});
}

export const __testing = { checkOneRun, checkAllRuns, runState };
