// Run from the extension dir: node --experimental-strip-types test/unit.ts
import assert from "node:assert/strict";
import { evaluateRun, seedState, STALL_THRESHOLD_MS, type RunLike, type WatchState } from "../pure.ts";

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
	sessionName: "ABC-1-code-monkey",
	label: "ABC-1",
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
	assert.ok(result.alertText?.includes("ABC-1"));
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

if (failures > 0) {
	console.log(`\n${failures} FAILED`);
	process.exit(1);
}
console.log("\nALL PASS");
