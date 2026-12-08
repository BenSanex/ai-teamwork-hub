// Run from the extension dir: node --experimental-strip-types test/unit.ts
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { durableProgress, evaluateRun, seedState, STALL_THRESHOLD_MS, type RunLike, type WatchState } from "../pure.ts";

let failures = 0;
function check(name: string, fn: () => void): void {
	try {
		fn();
		console.log(`PASS ${name}`);
	} catch (e) {
		failures++;
		console.log(`FAIL ${name}\n  ${(e as Error).message}`);
	}
}

const baseRun: RunLike = {
	sessionId: "run-1",
	sessionName: "TASK-1-code-monkey",
	label: "TASK-1",
	startedAt: new Date(Date.now() - 60_000).toISOString(),
};

function freshState(now: number): WatchState {
	return { lastProgressMs: now, alerted: false, deadAlerted: false };
}

check("dead process alerts immediately, regardless of stall threshold", () => {
	const now = Date.now();
	const result = evaluateRun({ run: { ...baseRun, pid: 4321 }, state: freshState(now), isDead: true, lastActivityAt: undefined, lastToolCall: undefined, now });
	assert.ok(result.alertText?.includes("process is gone"));
	assert.equal(result.state.deadAlerted, true);
});

check("dead-process alert fires only once (deadAlerted suppresses repeats)", () => {
	const now = Date.now();
	const first = evaluateRun({ run: { ...baseRun, pid: 1 }, state: freshState(now), isDead: true, lastActivityAt: undefined, lastToolCall: undefined, now });
	const second = evaluateRun({ run: { ...baseRun, pid: 1 }, state: first.state, isDead: true, lastActivityAt: undefined, lastToolCall: undefined, now: now + 60_000 });
	assert.equal(second.alertText, undefined);
});

check("no alert before the stall threshold", () => {
	const now = Date.now();
	const state: WatchState = { lastProgressMs: now - (STALL_THRESHOLD_MS - 60_000), alerted: false, deadAlerted: false };
	const result = evaluateRun({ run: baseRun, state, isDead: false, lastActivityAt: undefined, lastToolCall: undefined, now });
	assert.equal(result.alertText, undefined);
});

check("alert fires once the stall threshold is crossed, with minutes/since/tool call in the text", () => {
	const now = Date.now();
	const lastProgressMs = now - (STALL_THRESHOLD_MS + 5 * 60_000);
	const state: WatchState = { lastProgressMs, alerted: false, deadAlerted: false };
	const result = evaluateRun({
		run: baseRun,
		state,
		isDead: false,
		lastActivityAt: new Date(lastProgressMs).toISOString(),
		lastToolCall: "bash(python3 - <<'EOF' ...)",
		now,
	});
	assert.ok(result.alertText?.includes("TASK-1"));
	assert.ok(result.alertText?.includes("no progress for 20 min"));
	assert.ok(result.alertText?.includes(new Date(lastProgressMs).toISOString()));
	assert.ok(result.alertText?.includes("current tool call: bash(python3"));
	assert.equal(result.state.alerted, true);
});

check("does not re-alert on the next tick once already alerted for this stall", () => {
	const now = Date.now();
	const lastProgressMs = now - (STALL_THRESHOLD_MS + 5 * 60_000);
	const state: WatchState = { lastProgressMs, alerted: true, deadAlerted: false };
	const result = evaluateRun({ run: baseRun, state, isDead: false, lastActivityAt: new Date(lastProgressMs).toISOString(), lastToolCall: undefined, now });
	assert.equal(result.alertText, undefined);
});

check("re-arms once progress resumes, then can alert again on a later stall", () => {
	const now = Date.now();
	const lastProgressMs = now - (STALL_THRESHOLD_MS + 5 * 60_000);
	let state: WatchState = { lastProgressMs, alerted: true, deadAlerted: false };

	// Progress is observed (a newer lastActivityAt) -> re-armed, no alert this tick.
	const progressAt = now - 60_000;
	const afterProgress = evaluateRun({ run: baseRun, state, isDead: false, lastActivityAt: new Date(progressAt).toISOString(), lastToolCall: undefined, now });
	assert.equal(afterProgress.alertText, undefined);
	assert.equal(afterProgress.state.alerted, false);
	assert.equal(afterProgress.state.lastProgressMs, progressAt);
	state = afterProgress.state;

	// Stalls again from the new progress point.
	const laterNow = progressAt + STALL_THRESHOLD_MS + 60_000;
	const secondStall = evaluateRun({ run: baseRun, state, isDead: false, lastActivityAt: new Date(progressAt).toISOString(), lastToolCall: undefined, now: laterNow });
	assert.ok(secondStall.alertText?.includes("no progress"));
});

check("an expected quiet period suppresses the stall alert until it expires", () => {
	const now = Date.now();
	const lastProgressMs = now - (STALL_THRESHOLD_MS + 5 * 60_000);
	const run: RunLike = { ...baseRun, expectWaitUntil: new Date(now + 10 * 60_000).toISOString() };
	const state: WatchState = { lastProgressMs, alerted: false, deadAlerted: false };
	const quiet = evaluateRun({ run, state, isDead: false, lastActivityAt: new Date(lastProgressMs).toISOString(), lastToolCall: undefined, now });
	assert.equal(quiet.alertText, undefined);

	const afterExpiry = evaluateRun({ run, state, isDead: false, lastActivityAt: new Date(lastProgressMs).toISOString(), lastToolCall: undefined, now: now + 11 * 60_000 });
	assert.ok(afterExpiry.alertText?.includes("no progress"));
});

check("seedState falls back to Date.now() for an unparseable startedAt", () => {
	const before = Date.now();
	const s = seedState({ ...baseRun, startedAt: "not-a-date" });
	assert.ok(s.lastProgressMs >= before);
});

// ---------- durableProgress (real sqlite, read-only) ----------
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "watchdog-sqlite-test-"));
const dbPath = path.join(tmpDir, "runs.sqlite");
try {
	const setup = new DatabaseSync(dbPath);
	setup.exec(`
		CREATE TABLE tasks (
			id INTEGER PRIMARY KEY,
			conversation_id INTEGER NOT NULL,
			kind TEXT NOT NULL,
			status TEXT NOT NULL,
			abort_requested INTEGER NOT NULL,
			background INTEGER NOT NULL,
			record TEXT NOT NULL
		);
		CREATE TABLE entries (
			id INTEGER PRIMARY KEY,
			conversation_id INTEGER NOT NULL,
			head INTEGER,
			commit_seq INTEGER NOT NULL,
			record TEXT NOT NULL
		);
	`);
	const taskStartedAt = Date.now() - 120_000;
	const taskEndedAt = Date.now() - 100_000;
	setup
		.prepare("INSERT INTO tasks (id, conversation_id, kind, status, abort_requested, background, record) VALUES (?, ?, 'pi.tool', 'running', 0, 0, ?)")
		.run(1, 525, JSON.stringify({ id: 1, conversationId: 525, startedAt: taskStartedAt, endedAt: taskEndedAt }));

	const entryTimestamp = Date.now() - 30_000;
	const entryRecord = {
		model: [
			{
				role: "assistant",
				content: [{ type: "toolCall", name: "bash", arguments: { command: "echo hello world this is a long bash command for truncation testing".repeat(5) } }],
				timestamp: entryTimestamp,
			},
		],
	};
	setup.prepare("INSERT INTO entries (id, conversation_id, head, commit_seq, record) VALUES (?, ?, NULL, 1, ?)").run(1, 525, JSON.stringify(entryRecord));
	setup.close();

	check("durableProgress reads the latest task/entry timestamps and truncates the tool call", () => {
		const info = durableProgress(dbPath, 525);
		assert.equal(info.lastActivityAt, new Date(entryTimestamp).toISOString());
		assert.ok(info.lastToolCall?.startsWith("bash(echo hello"));
		assert.ok((info.lastToolCall?.length ?? 0) <= "bash(".length + 200 + ")".length);
	});

	check("durableProgress on an unknown conversation id yields no signal, not a throw", () => {
		const info = durableProgress(dbPath, 999999);
		assert.equal(info.lastActivityAt, undefined);
		assert.equal(info.lastToolCall, undefined);
	});

	check("durableProgress on a missing file yields no signal, not a throw", () => {
		const info = durableProgress(path.join(tmpDir, "nope.sqlite"), 525);
		assert.equal(info.lastActivityAt, undefined);
		assert.equal(info.lastToolCall, undefined);
	});
} finally {
	fs.rmSync(tmpDir, { recursive: true, force: true });
}

if (failures > 0) {
	console.log(`\n${failures} FAILED`);
	process.exit(1);
}
console.log("\nALL PASS");
