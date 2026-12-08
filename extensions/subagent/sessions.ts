/**
 * Persistent sessions, workstream labels, and the live run registry.
 *
 * The stock example runs every subagent with `--no-session`: the child pi exits
 * and its context is gone. Here each run gets a real session file plus a stable
 * copy of its system prompt, which is everything needed to reattach later with
 * the agent's persona intact.
 *
 * The registry is what lets the TUI draw a live tree of running agents. It is a
 * directory of one small JSON file per run rather than a single shared file:
 * parallel dispatch runs four children at once, each nested lead spawns more,
 * and every one of those is a separate OS process. Concurrent writers to one
 * file would clobber each other, whereas a process that only ever writes its
 * own files cannot.
 */

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { randomUUID } from "node:crypto";
import * as path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

/**
 * Workstream label of this pi process, propagated parent -> child through the
 * environment like the depth counter.
 *
 * A lead dispatched for TASK-2513 carries label "TASK-2513", so its workers
 * name themselves TASK-2513-code-monkey, TASK-2513-test-runner, and so on.
 */
export const LABEL_ENV_VAR = "PI_SUBAGENT_LABEL";

/** This process's own run id, set by whichever parent spawned it. */
export const RUN_ID_ENV_VAR = "PI_SUBAGENT_RUN_ID";

/** Id of the interactive session at the root of the whole tree. */
export const ROOT_ID_ENV_VAR = "PI_SUBAGENT_ROOT";

/**
 * Identity of the current process within the tree.
 *
 * The top-level interactive session inherits neither variable, so it mints a
 * root id and reports no parent. Everything below inherits both.
 */
export const SELF_RUN_ID: string | null = process.env[RUN_ID_ENV_VAR]?.trim() || null;
// pi re-evaluates extensions on /reload, so a minted root id lives on globalThis;
// otherwise every reload would orphan the runs dispatched before it.
const ROOT_ID_KEY = Symbol.for("subagent.root-id");
export const ROOT_ID: string =
	process.env[ROOT_ID_ENV_VAR]?.trim() || ((globalThis as any)[ROOT_ID_KEY] ??= randomUUID());

export type RunStatus = "running" | "done" | "failed" | "interrupted";

export interface SubagentRun {
	sessionId: string;
	sessionName: string;
	sessionDir: string;
	agent: string;
	tier: "lead" | "worker";
	label: string;
	task: string;
	cwd: string;
	promptPath: string | null;
	model?: string;
	tools?: string[];
	depth: number;
	startedAt: string;
	status: RunStatus;
	finishedAt?: string;
	/** Run that spawned this one; null when dispatched from the root session. */
	parentRunId: string | null;
	/** Root session this run belongs to, so one TUI never shows another's tree. */
	rootId: string;
	/** A spawned `pi` child process (default, field omitted) or an in-process pi-durable Harness conversation. */
	runner?: "spawned" | "durable";
	/**
	 * Claude Code transcript session id backing a durable run's conversation, captured from the Claude Agent SDK
	 * provider's `onSessionId`. Needed alongside `sessionId` (the pi-durable conversation id) because resuming the
	 * Claude side of a durable run after a process restart is a second, separate resume call.
	 */
	claudeSessionId?: string;
	/** OS pid of the spawned child process, set right after `spawn()`. Absent for durable runs and for records
	 *  written before this field existed. Restart recovery's only way to tell a dead process run from a live one. */
	pid?: number;
	/** OS pid of the pi process hosting a durable run's in-process conversation, set when the run is created or
	 *  (re)resumed. Lets restart recovery tell "alive in another pi window" from "its host crashed" for the
	 *  runner that has no child OS process of its own to check - absent means unverifiable, never resumable. */
	hostPid?: number;
	/** Set by restart recovery when a `running` record's process/conversation was found dead at startup. */
	interruptedAt?: string;
	/** Last write time of the run's own session transcript file, as of when restart recovery found it dead. */
	lastActivityAt?: string;
	/** One-line summary of the last tool call seen in the transcript, as of when restart recovery found it dead. */
	lastToolCall?: string;
	/** Set by restart recovery when a durable run was auto-resumed after a restart, so a later recovery pass
	 *  (or a human) can see this one has already been picked back up once. */
	autoResumedAt?: string;
	/** Set by the `expect_wait` tool: the watchdog (extensions/watchdog) stays quiet about this run making no
	 *  progress until this ISO timestamp passes, for a lead/worker that knows it is about to go quiet for a
	 *  while (a long build, a VM boot) and does not want that mistaken for a stall. */
	expectWaitUntil?: string;
	/** Latest report_up note from this run, and when it was sent. */
	lastNote?: string;
	lastNoteAt?: string;
	/** Why the run ended, when someone marked it failed on purpose (the chief of staff killing a run). A "failed"
	 *  record carrying this is reported as "stopped", not "failed". */
	error?: string;
}

export function getSubagentSessionDir(): string {
	return path.join(getAgentDir(), "subagent-sessions");
}

export function getSubagentPromptDir(): string {
	return path.join(getAgentDir(), "subagent-prompts");
}

function getRunsDir(): string {
	return path.join(getAgentDir(), "subagent-runs");
}

/**
 * Strip a label down to filename-safe characters without touching case.
 *
 * Ticket keys are the common case and they are conventionally upper case, so
 * lowercasing here would turn TASK-2513 into app-2513 and make the session
 * names stop matching what the ticket is actually called.
 */
function sanitizeLabel(text: string, maxLength: number): string {
	return text
		.replace(/[^A-Za-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, maxLength);
}

/**
 * Slugify free text into something usable inside a session name.
 *
 * Used only for the no-ticket fallback, where the source is a sentence rather
 * than an identifier and lowercasing reads better.
 */
function slugify(text: string, maxLength: number): string {
	const slug = text
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
	if (slug.length <= maxLength) return slug;
	// Cut on a word boundary when there is one, so labels do not end mid-word.
	const clipped = slug.slice(0, maxLength);
	const lastDash = clipped.lastIndexOf("-");
	return lastDash > maxLength / 2 ? clipped.slice(0, lastDash) : clipped;
}

/**
 * Work out the workstream label a dispatch belongs to.
 *
 * Inheriting beats deriving: once a lead owns a label, everything below it
 * shares that label, which is what keeps a whole ticket's runs grouped under
 * one prefix. Only the top-level session derives a fresh one.
 */
export function resolveWorkstreamLabel(task: string, explicit?: string): string {
	const inherited = process.env[LABEL_ENV_VAR]?.trim();
	if (inherited) return inherited;

	if (explicit?.trim()) return sanitizeLabel(explicit, 40) || "work";

	// A ticket key is the most useful label available, and the task text almost
	// always carries one in this workspace (TASK-2513, TASK-4248).
	const ticket = task.match(/\b[A-Z][A-Z0-9]*-\d+\b/);
	if (ticket) return ticket[0];

	return slugify(task.split(/\s+/).slice(0, 5).join(" "), 32) || "work";
}

/**
 * Build a session name, disambiguating against runs already recorded.
 *
 * Parallel dispatches routinely reuse one agent (two scouts, three workers), so
 * without a suffix their sessions would be indistinguishable in the picker.
 */
export function buildSessionName(label: string, agentName: string, existing: SubagentRun[]): string {
	const base = `${label}-${agentName}`;
	const taken = new Set(existing.map((r) => r.sessionName));
	if (!taken.has(base)) return base;

	for (let n = 2; n < 1000; n++) {
		const candidate = `${base}-${n}`;
		if (!taken.has(candidate)) return candidate;
	}
	return `${base}-${Date.now()}`;
}

/**
 * Persist an agent's system prompt where a later reattach can find it.
 *
 * The stock example wrote this to a mkdtemp directory and deleted it in a
 * `finally`, which is correct for a fire-and-forget run but leaves a resumed
 * session with no persona. Content is derived from the agent definition, so
 * rewriting it per run is idempotent and picks up edits to the agent file.
 */
export function writeAgentPrompt(agentName: string, prompt: string): string {
	const dir = getSubagentPromptDir();
	fs.mkdirSync(dir, { recursive: true });
	const safeName = agentName.replace(/[^\w.-]+/g, "_");
	const filePath = path.join(dir, `${safeName}.md`);
	fs.writeFileSync(filePath, prompt, { encoding: "utf-8", mode: 0o600 });
	return filePath;
}

function runFilePath(sessionId: string): string {
	return path.join(getRunsDir(), `${sessionId}.json`);
}

export function recordRun(run: SubagentRun): void {
	try {
		fs.mkdirSync(getRunsDir(), { recursive: true });
		fs.writeFileSync(runFilePath(run.sessionId), JSON.stringify(run, null, 2), "utf-8");
	} catch {
		// Losing the registry costs discoverability in the picker, not the run.
	}
}

/**
 * Full path of a run's own transcript (named <timestamp>_<sessionId>.jsonl by pi's session storage), or null.
 * Passing this to pi's --session makes it open the file directly; a bare id is looked up by header id and
 * filtered by cwd, and a miss silently starts a brand-new session.
 */
export function findSessionFile(sessionDir: string, sessionId: string): string | null {
	try {
		const match = fs.readdirSync(sessionDir).find((f) => f.endsWith(`_${sessionId}.jsonl`));
		return match ? path.join(sessionDir, match) : null;
	} catch {
		return null;
	}
}

export function updateRunStatus(sessionId: string, status: RunStatus): void {
	try {
		const filePath = runFilePath(sessionId);
		const run = JSON.parse(fs.readFileSync(filePath, "utf-8")) as SubagentRun;
		run.status = status;
		run.finishedAt = new Date().toISOString();
		fs.writeFileSync(filePath, JSON.stringify(run, null, 2), "utf-8");
	} catch {
		/* a run we cannot update just keeps its previous status */
	}
}

/** Record (or update, on resume) the pid of the pi process currently hosting a durable run's conversation. */
export function updateRunHostPid(sessionId: string, hostPid: number): void {
	try {
		const filePath = runFilePath(sessionId);
		const run = JSON.parse(fs.readFileSync(filePath, "utf-8")) as SubagentRun;
		run.hostPid = hostPid;
		fs.writeFileSync(filePath, JSON.stringify(run, null, 2), "utf-8");
	} catch {
		/* a run we cannot update just has a stale hostPid on record; the next restart treats it as unverifiable */
	}
}

/** Record a spawned run's OS pid, once spawn() has returned one. Restart recovery's only signal for whether a
 *  running process record still has a live process behind it. */
export function updateRunPid(sessionId: string, pid: number | undefined): void {
	if (pid === undefined) return;
	try {
		const filePath = runFilePath(sessionId);
		const run = JSON.parse(fs.readFileSync(filePath, "utf-8")) as SubagentRun;
		run.pid = pid;
		fs.writeFileSync(filePath, JSON.stringify(run, null, 2), "utf-8");
	} catch {
		/* a run we cannot update just has no pid on record; recovery then treats it as dead */
	}
}

/**
 * Whether pid still names a live process, cross-platform.
 *
 * process.kill(pid, 0) sends no signal on any platform (Windows included) - it only asks the OS whether the pid
 * is openable, which is exactly the existence check restart recovery needs. EPERM means the pid exists but is
 * owned by someone else, which still counts as alive; any other error means it is gone.
 */
export function isProcessAlive(pid: number | undefined): boolean {
	if (pid === undefined) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException)?.code === "EPERM";
	}
}

/** `isProcessAlive`'s pid list, plus every running process's own command line, for `findProcessBySessionId`'s
 *  substring search. One shell-out per call rather than cached: this only runs for the handful of records a
 *  liveness check actually needs, at startup or on a steer call, not in a hot loop. */
function listProcessCommandLines(): string[] | undefined {
	try {
		if (process.platform === "win32") {
			const out = execFileSync(
				"powershell.exe",
				["-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_Process | Select-Object -ExpandProperty CommandLine"],
				{ encoding: "utf8", timeout: 10_000 },
			);
			return out.split(/\r?\n/);
		}
		const out = execFileSync("ps", ["-eo", "args"], { encoding: "utf8", timeout: 10_000 });
		return out.split("\n");
	} catch {
		return undefined;
	}
}

/**
 * Fallback liveness check for a process-run record with no recorded `pid` (dispatched before that field existed).
 * The spawned child's own command line always carries its session id (`--session-id`/`--session <uuid>`, see
 * runSingleAgentInner's `args`), so a substring search across every live process's command line stands in for
 * the pid check. "unverified" (the process listing itself failed - permissions, a missing tool, a transient
 * shell-out error) is a distinct outcome from "dead": a caller must not treat an unverified check as proof of
 * death, only as "we don't actually know" - the same rule a missing `pid` already follows.
 */
export function isProcessAliveBySessionId(sessionId: string): "alive" | "dead" | "unverified" {
	const lines = listProcessCommandLines();
	if (lines === undefined) return "unverified";
	return lines.some((line) => line.includes(sessionId)) ? "alive" : "dead";
}

/**
 * Mark a running process record as interrupted because restart recovery found no live process behind it.
 * A no-op if the record has already moved past running by the time this runs - recovery must never overwrite a
 * real outcome.
 */
export function markRunInterrupted(
	sessionId: string,
	info: { interruptedAt: string; lastActivityAt?: string; lastToolCall?: string },
): void {
	try {
		const filePath = runFilePath(sessionId);
		const run = JSON.parse(fs.readFileSync(filePath, "utf-8")) as SubagentRun;
		if (run.status !== "running") return;
		run.status = "interrupted";
		run.interruptedAt = info.interruptedAt;
		if (info.lastActivityAt) run.lastActivityAt = info.lastActivityAt;
		if (info.lastToolCall) run.lastToolCall = info.lastToolCall;
		fs.writeFileSync(filePath, JSON.stringify(run, null, 2), "utf-8");
	} catch {
		/* a record we cannot mark just keeps showing as running until the next restart */
	}
}

/** Cap for `setExpectWait`: long enough for a real build/VM-boot wait, short enough that a run cannot silence
 *  the watchdog indefinitely by mistake. */
export const MAX_EXPECT_WAIT_MINUTES = 180;

/**
 * Record an expected quiet period for a run (see SubagentRun.expectWaitUntil): the watchdog will not alert on
 * this run's lack of progress until the returned timestamp passes. `minutes` is clamped to [1, MAX_EXPECT_WAIT_MINUTES].
 * Returns the new deadline, or null if the record could not be updated.
 */
export function setExpectWait(sessionId: string, minutes: number): string | null {
	const clamped = Math.max(1, Math.min(Number.isFinite(minutes) ? minutes : 1, MAX_EXPECT_WAIT_MINUTES));
	try {
		const filePath = runFilePath(sessionId);
		const run = JSON.parse(fs.readFileSync(filePath, "utf-8")) as SubagentRun;
		const until = new Date(Date.now() + clamped * 60_000).toISOString();
		run.expectWaitUntil = until;
		fs.writeFileSync(filePath, JSON.stringify(run, null, 2), "utf-8");
		return until;
	} catch {
		return null;
	}
}

/** Record a run's latest report_up note on its record. */
export function updateRunNote(sessionId: string, message: string, at: string): void {
	try {
		const filePath = runFilePath(sessionId);
		const run = JSON.parse(fs.readFileSync(filePath, "utf-8")) as SubagentRun;
		run.lastNote = message.slice(0, 500);
		run.lastNoteAt = at;
		fs.writeFileSync(filePath, JSON.stringify(run, null, 2), "utf-8");
	} catch {
		/* the note still reaches the mailbox; only the tree's last-note line is missing */
	}
}

/** Mark a durable run's record as resumed (back to running, with a timestamp recovery can show in its notice). */
export function markRunAutoResumed(sessionId: string): void {
	try {
		const filePath = runFilePath(sessionId);
		const run = JSON.parse(fs.readFileSync(filePath, "utf-8")) as SubagentRun;
		run.status = "running";
		run.autoResumedAt = new Date().toISOString();
		delete run.finishedAt;
		fs.writeFileSync(filePath, JSON.stringify(run, null, 2), "utf-8");
	} catch {
		/* a record we cannot update still gets resumed; only its display lags */
	}
}

/** How long a resume claim is honoured before it is treated as abandoned (see claimRunResume). Generous: a
 *  resumed run doing real work (compile, bash, model calls) can easily run for minutes; this only needs to be
 *  shorter than "nobody will ever restart pi again". */
const RESUME_CLAIM_STALE_MS = 15 * 60 * 1000;

/**
 * Claim exclusive right to auto-resume one run, so two pi windows starting at once (or a session restarting
 * mid-/reload) cannot both resume the same durable conversation concurrently.
 *
 * "wx" is an atomic create-if-absent at the OS level: exactly one caller's writeFileSync succeeds when two race
 * for the same path, the rest throw EEXIST. The lock is per run id and is removed once the resume attempt
 * finishes (success or failure) by the returned release function - but a resumer that is itself killed
 * mid-resume (the exact failure mode this whole feature exists to recover from) never calls that release, so a
 * claim older than RESUME_CLAIM_STALE_MS is treated as abandoned and reclaimed rather than blocking that run
 * from ever being resumed again.
 */
export function claimRunResume(sessionId: string): (() => void) | null {
	const dir = path.join(getRunsDir(), ".resume-claims");
	const claimPath = path.join(dir, `${sessionId}.claim`);
	try {
		fs.mkdirSync(dir, { recursive: true });
		try {
			const age = Date.now() - fs.statSync(claimPath).mtimeMs;
			if (age > RESUME_CLAIM_STALE_MS) fs.unlinkSync(claimPath);
		} catch {
			/* no existing claim, or it vanished between stat and unlink - either way, proceed to create one */
		}
		fs.writeFileSync(claimPath, `${process.pid} ${new Date().toISOString()}`, { flag: "wx" });
	} catch {
		return null;
	}
	return () => {
		try {
			fs.unlinkSync(claimPath);
		} catch {
			/* already gone */
		}
	};
}

/**
 * Find a run's own session transcript file under sessionDir (named <timestamp>_<sessionId>.jsonl by pi's session
 * storage) and, if present, its last write time and a one-line summary of the last tool call seen in it. Used
 * only by restart recovery's notice, so a best-effort miss just means a thinner notice line, not a failure.
 */
export function lastSessionActivity(
	sessionDir: string,
	sessionId: string,
	maxToolArgLen = 80,
): { lastActivityAt?: string; lastToolCall?: string } {
	let file: string | undefined;
	try {
		const match = fs.readdirSync(sessionDir).find((f) => f.endsWith(`_${sessionId}.jsonl`));
		file = match ? path.join(sessionDir, match) : undefined;
	} catch {
		return {};
	}
	if (!file) return {};

	let lastActivityAt: string | undefined;
	try {
		lastActivityAt = fs.statSync(file).mtime.toISOString();
	} catch {
		/* no mtime available; still try the tail below */
	}

	let lastToolCall: string | undefined;
	try {
		const TAIL_BYTES = 64 * 1024;
		const fd = fs.openSync(file, "r");
		const size = fs.fstatSync(fd).size;
		const start = Math.max(0, size - TAIL_BYTES);
		const buf = Buffer.alloc(size - start);
		fs.readSync(fd, buf, 0, buf.length, start);
		fs.closeSync(fd);
		const lines = buf.toString("utf-8").split("\n").filter((l) => l.trim());
		for (let i = lines.length - 1; i >= 0; i--) {
			let msg: { role?: string; content?: Array<Record<string, unknown>> };
			try {
				msg = JSON.parse(lines[i]);
			} catch {
				continue;
			}
			if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
			const call = [...msg.content].reverse().find((b) => b?.type === "toolCall") as
				| { name?: string; arguments?: Record<string, unknown> }
				| undefined;
			if (!call) continue;
			const firstStringArg = call.arguments ? Object.values(call.arguments).find((v) => typeof v === "string") : undefined;
			lastToolCall = firstStringArg ? `${call.name}(${String(firstStringArg).slice(0, maxToolArgLen)})` : `${call.name}`;
			break;
		}
	} catch {
		/* a transcript we cannot tail just reports no last tool call */
	}

	return { lastActivityAt, lastToolCall };
}

/**
 * Record a durable run's Claude Code transcript id once the provider reports it.
 *
 * Fired well after `recordRun`, off the SDK provider's `onSessionId` callback, so this only ever updates an
 * existing record rather than racing to create one.
 */
export function updateRunClaudeSessionId(sessionId: string, claudeSessionId: string): void {
	try {
		const filePath = runFilePath(sessionId);
		const run = JSON.parse(fs.readFileSync(filePath, "utf-8")) as SubagentRun;
		run.claudeSessionId = claudeSessionId;
		fs.writeFileSync(filePath, JSON.stringify(run, null, 2), "utf-8");
	} catch {
		/* a run we cannot update is still resumable through pi-durable's own history */
	}
}

/** All recorded runs, newest first. */
export function listRuns(limit = 200): SubagentRun[] {
	let entries: string[];
	try {
		entries = fs.readdirSync(getRunsDir()).filter((f) => f.endsWith(".json"));
	} catch {
		return [];
	}

	const runs: SubagentRun[] = [];
	for (const entry of entries) {
		try {
			runs.push(JSON.parse(fs.readFileSync(path.join(getRunsDir(), entry), "utf-8")) as SubagentRun);
		} catch {
			// A half-written file from a concurrent writer is skipped rather than
			// failing the whole listing.
		}
	}

	runs.sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1));
	return runs.slice(0, limit);
}

/**
 * Find a recorded run by session id, exact session name, or unique suffix.
 *
 * Callers reference runs by whatever they saw in the tree widget, which shows
 * names rather than uuids.
 */
export function findRun(idOrName: string): SubagentRun | null {
	const needle = idOrName.trim();
	if (!needle) return null;

	const runs = listRuns(500);
	return (
		runs.find((r) => r.sessionId === needle) ??
		runs.find((r) => r.sessionName === needle) ??
		runs.find((r) => r.sessionName.toLowerCase() === needle.toLowerCase()) ??
		runs.find((r) => r.sessionId.startsWith(needle)) ??
		null
	);
}

/**
 * Mark a finished run as live again because it is being resumed.
 *
 * Reuses the existing record rather than writing a second one, so the tree does
 * not sprout a duplicate node for what is one continuing agent.
 */
export function reopenRun(sessionId: string): void {
	try {
		const filePath = runFilePath(sessionId);
		const run = JSON.parse(fs.readFileSync(filePath, "utf-8")) as SubagentRun;
		run.status = "running";
		delete run.finishedAt;
		fs.writeFileSync(filePath, JSON.stringify(run, null, 2), "utf-8");
	} catch {
		/* a record we cannot reopen still resumes; only its status display lags */
	}
}

/** Runs belonging to this process's tree, newest first. */
export function listTreeRuns(limit = 200): SubagentRun[] {
	return listRuns(limit).filter((r) => r.rootId === ROOT_ID);
}

/**
 * Delete run records older than the cutoff.
 *
 * Sessions themselves are kept; only the index entries expire, so the directory
 * does not grow without bound across weeks of use.
 */
export function pruneRuns(maxAgeMs = 7 * 24 * 60 * 60 * 1000): void {
	const cutoff = Date.now() - maxAgeMs;
	for (const run of listRuns(1000)) {
		const started = new Date(run.startedAt).getTime();
		if (Number.isFinite(started) && started < cutoff) {
			try {
				fs.unlinkSync(runFilePath(run.sessionId));
			} catch {
				/* ignore */
			}
		}
	}
}

/**
 * Command line that reattaches to a recorded run interactively.
 *
 * Re-applies the persona, model, and tool allowlist so the reopened session is
 * the same agent rather than a generic pi pointed at its transcript.
 */
export function buildReattachArgs(run: SubagentRun): string[] {
	const args = ["--session-dir", run.sessionDir, "--session", run.sessionId];
	if (run.promptPath && fs.existsSync(run.promptPath)) {
		args.push("--append-system-prompt", run.promptPath);
	}
	if (run.model) args.push("--model", run.model);
	if (run.tools && run.tools.length > 0) args.push("--tools", run.tools.join(","));
	return args;
}
