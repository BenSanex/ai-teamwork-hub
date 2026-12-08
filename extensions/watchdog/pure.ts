/**
 * Pure watchdog logic (stall/re-arm decision, sqlite progress parsing) with no
 * `@earendil-works/pi-coding-agent` dependency, so it can be unit-tested with plain node -
 * index.ts only resolves inside pi's own extension loader (see durable-subagent/pure.ts for
 * the same split, for the same reason).
 */
import { DatabaseSync } from "node:sqlite";

export const STALL_THRESHOLD_MS = 15 * 60 * 1000;
export const TOOL_CALL_MAX_LEN = 200;

export interface RunLike {
	sessionId: string;
	sessionName: string;
	label: string;
	pid?: number;
	startedAt: string;
	expectWaitUntil?: string;
}

export interface WatchState {
	/** Timestamp (ms) of the most recent progress observed for this run. */
	lastProgressMs: number;
	/** Set once an alert has fired for the current stall; cleared when progress resumes. */
	alerted: boolean;
	/** Set once a dead-process alert has fired, so it is not repeated every tick. */
	deadAlerted: boolean;
}

export function formatWho(run: RunLike): string {
	return run.label ? `${run.label} (${run.sessionName})` : run.sessionName;
}

export function seedState(run: RunLike): WatchState {
	const started = Date.parse(run.startedAt);
	return { lastProgressMs: Number.isFinite(started) ? started : Date.now(), alerted: false, deadAlerted: false };
}

export interface EvaluateResult {
	state: WatchState;
	alertText?: string;
}

/**
 * One tick's decision for one run, given the previous state and freshly observed signals.
 * No I/O: the caller (index.ts) reads the process/transcript/sqlite state and passes it in.
 */
export function evaluateRun(params: {
	run: RunLike;
	state: WatchState;
	isDead: boolean;
	lastActivityAt: string | undefined;
	lastToolCall: string | undefined;
	now: number;
}): EvaluateResult {
	const { run, isDead, lastActivityAt, lastToolCall, now } = params;
	const state = { ...params.state };
	const who = formatWho(run);

	if (!state.deadAlerted && isDead) {
		state.deadAlerted = true;
		return { state, alertText: `[watchdog] ${who}: process is gone (pid ${run.pid ?? "unknown"}), but its run record still says running.` };
	}

	if (run.expectWaitUntil && Date.parse(run.expectWaitUntil) > now) return { state }; // declared quiet period

	const progressMs = lastActivityAt ? Date.parse(lastActivityAt) : undefined;
	if (progressMs !== undefined && progressMs > state.lastProgressMs) {
		state.lastProgressMs = progressMs;
		state.alerted = false; // re-armed: progress was made since any earlier alert
	}

	const stalledMs = now - state.lastProgressMs;
	if (stalledMs < STALL_THRESHOLD_MS || state.alerted) return { state };

	state.alerted = true;
	const sinceIso = new Date(state.lastProgressMs).toISOString();
	const minutes = Math.max(0, Math.round(stalledMs / 60_000));
	const toolPart = lastToolCall ? `, current tool call: ${lastToolCall.slice(0, TOOL_CALL_MAX_LEN)}` : "";
	return { state, alertText: `[watchdog] ${who}: no progress for ${minutes} min (since ${sinceIso})${toolPart}.` };
}

export interface ProgressInfo {
	lastActivityAt?: string;
	lastToolCall?: string;
}

/** Reads the latest task/entry for one conversation out of pi-durable's sqlite store, read-only.
 *  Never throws: any failure (file busy, bad JSON, unknown conversation) just yields no signal. */
export function durableProgress(sqlitePath: string, conversationId: number): ProgressInfo {
	let db: InstanceType<typeof DatabaseSync> | undefined;
	try {
		db = new DatabaseSync(sqlitePath, { readOnly: true });

		let lastMs: number | undefined;
		const taskRows = db.prepare("SELECT record FROM tasks WHERE conversation_id = ? ORDER BY id DESC LIMIT 5").all(conversationId) as Array<{
			record: string;
		}>;
		for (const row of taskRows) {
			try {
				const rec = JSON.parse(row.record) as { startedAt?: number; endedAt?: number };
				const t = Math.max(rec.startedAt ?? 0, rec.endedAt ?? 0);
				if (t && (lastMs === undefined || t > lastMs)) lastMs = t;
			} catch {
				// one unparseable task record just contributes no timestamp
			}
		}

		let lastToolCall: string | undefined;
		const entryRows = db.prepare("SELECT record FROM entries WHERE conversation_id = ? ORDER BY id DESC LIMIT 5").all(conversationId) as Array<{
			record: string;
		}>;
		for (const row of entryRows) {
			let rec: { model?: Array<{ role?: string; content?: unknown[]; timestamp?: number }> };
			try {
				rec = JSON.parse(row.record);
			} catch {
				continue;
			}
			for (const msg of rec.model ?? []) {
				if (typeof msg.timestamp === "number" && (lastMs === undefined || msg.timestamp > lastMs)) lastMs = msg.timestamp;
				if (lastToolCall || msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
				const call = [...msg.content].reverse().find((b) => (b as { type?: string })?.type === "toolCall") as
					| { name?: string; arguments?: Record<string, unknown> }
					| undefined;
				if (!call) continue;
				const firstStringArg = call.arguments ? Object.values(call.arguments).find((v) => typeof v === "string") : undefined;
				lastToolCall = firstStringArg ? `${call.name}(${String(firstStringArg).slice(0, TOOL_CALL_MAX_LEN)})` : call.name;
			}
		}

		return { lastActivityAt: lastMs !== undefined ? new Date(lastMs).toISOString() : undefined, lastToolCall };
	} catch {
		return {};
	} finally {
		try {
			db?.close();
		} catch {
			// never opened, or already closed
		}
	}
}
