// Web-side read model for the subagent registry (extensions/subagent/sessions.ts): the same
// run records and transcript files the TUI's tree widget draws from, reshaped for the agents
// panel's tree + viewer. Steering and aborting reuse the extension's own channels (the down
// mailbox, the live-job registries on globalThis) rather than inventing new ones.
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import { AGENT_DIR } from "./paths.ts";
import { postSteerMessage } from "../extensions/subagent/mailbox.ts";
import { markRunInterrupted } from "../extensions/subagent/sessions.ts";
import type { SubagentRun } from "../extensions/subagent/sessions.ts";

const execFileAsync = promisify(execFile);

const RUNS_DIR = path.join(AGENT_DIR, "subagent-runs");
const ID_RE = /^[A-Za-z0-9-]{8,100}$/;
const MAX_RUNS = 60;
const RECENT_MS = 24 * 60 * 60 * 1000;
const TRANSCRIPT_TAIL_BYTES = 64 * 1024;
const MAX_FIRST_READ_BYTES = 4 * 1024 * 1024;
const MAX_MESSAGES_FIRST_READ = 400;
const MAX_TASK_LEN = 300;
const MAX_MESSAGE_LEN = 8000;

export class AgentsError extends Error {
	status: number;
	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

export interface AgentViewModel {
	id: string;
	name: string;
	agent: string;
	tier: "lead" | "worker";
	label: string;
	task: string;
	status: SubagentRun["status"];
	startedAt: string;
	finishedAt?: string;
	parentRunId: string | null;
	depth: number;
	runner: "spawned" | "durable";
	lastNote?: string;
	lastNoteAt?: string;
	lastActivityAt?: string;
	lastToolCall?: string;
	expectWaitUntil?: string;
	ours: boolean;
	canSteer: boolean;
	canAbort: boolean;
}

interface ToolCallCacheEntry {
	mtimeMs: number;
	size: number;
	value: string | undefined;
}
const toolCallCache = new Map<string, ToolCallCacheEntry>();

function hostRootId(): string | undefined {
	return (globalThis as any)[Symbol.for("subagent.root-id")] as string | undefined;
}

function backgroundJobs(): Map<string, { controller: AbortController; run: SubagentRun }> | undefined {
	return (globalThis as any)[Symbol.for("subagent.background-jobs")];
}

function liveDurableJobs(): Map<string, { conversation: { submit(draft: unknown, context: unknown): Promise<unknown>; abort(context: unknown): unknown }; context: unknown }> | undefined {
	return (globalThis as any)[Symbol.for("durable-subagent.live-jobs")];
}

function loadRuns(): SubagentRun[] {
	let entries: string[];
	try {
		entries = fs.readdirSync(RUNS_DIR).filter((f) => f.endsWith(".json"));
	} catch {
		return [];
	}
	const runs: SubagentRun[] = [];
	for (const entry of entries) {
		const filePath = path.join(RUNS_DIR, entry);
		try {
			runs.push(JSON.parse(fs.readFileSync(filePath, "utf-8")) as SubagentRun);
		} catch {
			// A writer truncates then writes, so a read landing in between sees a half-written file;
			// one retry almost always lands after the write completes. Still-broken after that is
			// skipped rather than failing the whole listing.
			try {
				runs.push(JSON.parse(fs.readFileSync(filePath, "utf-8")) as SubagentRun);
			} catch {
				// give up on this one
			}
		}
	}
	return runs;
}

// Cache hits only: a run with no transcript file yet (just dispatched) must keep retrying every
// listing until the file appears, not get stuck caching "undefined" forever.
const transcriptFileCache = new Map<string, string>();

function findTranscriptFile(sessionDir: string, sessionId: string): string | undefined {
	const cached = transcriptFileCache.get(sessionId);
	if (cached !== undefined) return cached;
	try {
		const match = fs.readdirSync(sessionDir).find((f) => f.endsWith(`_${sessionId}.jsonl`));
		const file = match ? path.join(sessionDir, match) : undefined;
		if (file) transcriptFileCache.set(sessionId, file);
		return file;
	} catch {
		return undefined;
	}
}

function pruneToolCallCache(currentFiles: Set<string>): void {
	if (toolCallCache.size > 200) {
		toolCallCache.clear();
		return;
	}
	for (const file of toolCallCache.keys()) {
		if (!currentFiles.has(file)) toolCallCache.delete(file);
	}
}

/** One-line summary of the last assistant toolCall seen in the transcript's last 64KB, cached per
 *  file keyed by mtime+size so a quiet file is never re-read. */
function computeLastToolCall(file: string): string | undefined {
	let stat: fs.Stats;
	try {
		stat = fs.statSync(file);
	} catch {
		return undefined;
	}
	const cached = toolCallCache.get(file);
	if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.value;

	let value: string | undefined;
	try {
		const fd = fs.openSync(file, "r");
		const start = Math.max(0, stat.size - TRANSCRIPT_TAIL_BYTES);
		const buf = Buffer.alloc(stat.size - start);
		fs.readSync(fd, buf, 0, buf.length, start);
		fs.closeSync(fd);
		const lines = buf.toString("utf-8").split("\n").filter((l) => l.trim());
		for (let i = lines.length - 1; i >= 0; i--) {
			let entry: any;
			try {
				entry = JSON.parse(lines[i]);
			} catch {
				continue;
			}
			const msg = entry?.type === "message" ? entry.message : undefined;
			if (!msg || msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
			const call = [...msg.content].reverse().find((b: any) => b?.type === "toolCall") as
				| { name?: string; arguments?: Record<string, unknown> }
				| undefined;
			if (!call) continue;
			const firstStringArg = call.arguments ? Object.values(call.arguments).find((v) => typeof v === "string") : undefined;
			value = firstStringArg ? `${call.name}(${String(firstStringArg).slice(0, 80)})` : `${call.name}`;
			break;
		}
	} catch {
		value = undefined;
	}
	toolCallCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, value });
	return value;
}

function toViewModel(run: SubagentRun): AgentViewModel {
	const root = hostRootId();
	let lastActivityAt: string | undefined;
	let lastToolCall: string | undefined;
	if (run.runner !== "durable") {
		const file = findTranscriptFile(run.sessionDir, run.sessionId);
		if (file) {
			try {
				lastActivityAt = fs.statSync(file).mtime.toISOString();
			} catch {}
			// A finished run's transcript never changes again, so there is no point re-scanning its
			// last 64KB on every poll just to redisplay the same summary.
			if (run.status === "running") lastToolCall = computeLastToolCall(file);
		}
	}
	return {
		id: run.sessionId,
		name: run.sessionName,
		agent: run.agent,
		tier: run.tier,
		label: run.label,
		task: run.task.replace(/\s+/g, " ").trim().slice(0, MAX_TASK_LEN),
		status: run.status,
		startedAt: run.startedAt,
		finishedAt: run.finishedAt,
		parentRunId: run.parentRunId,
		depth: run.depth,
		runner: run.runner ?? "spawned",
		lastNote: run.lastNote,
		lastNoteAt: run.lastNoteAt,
		lastActivityAt,
		lastToolCall,
		expectWaitUntil: run.expectWaitUntil,
		ours: root !== undefined && run.rootId === root,
		canSteer: run.tier === "lead" && run.status === "running",
		canAbort: run.status === "running",
	};
}

export function listAgentRuns(): AgentViewModel[] {
	const now = Date.now();
	const selected = loadRuns().filter((r) => {
		if (r.status === "running") return true;
		const ts = new Date(r.finishedAt ?? r.startedAt).getTime();
		return Number.isFinite(ts) && now - ts < RECENT_MS;
	});
	// MAX_RUNS caps the listing, but a running run must never fall off it just because old
	// finished runs happen to crowd it out; finished runs fill whatever slots remain.
	const running = selected.filter((r) => r.status === "running");
	const finished = selected.filter((r) => r.status !== "running");
	finished.sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1));
	const remaining = Math.max(0, MAX_RUNS - running.length);
	const limited = [...running, ...finished.slice(0, remaining)];
	limited.sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1));

	const models = limited.map(toViewModel);
	const currentFiles = new Set<string>();
	for (const r of limited) {
		if (r.runner === "durable") continue;
		const file = findTranscriptFile(r.sessionDir, r.sessionId);
		if (file) currentFiles.add(file);
	}
	pruneToolCallCache(currentFiles);
	return models;
}

function requireRun(id: string): SubagentRun {
	if (!ID_RE.test(id)) throw new AgentsError(400, "invalid run id");
	const run = loadRuns().find((r) => r.sessionId === id);
	if (!run) throw new AgentsError(404, "no such run");
	return run;
}

function messageFromEntry(entry: any): unknown | null {
	if (entry?.type === "message") {
		const m = entry.message;
		if (!m || m.role === "system") return null;
		return {
			role: m.role,
			content: m.content,
			timestamp: m.timestamp,
			toolName: m.toolName,
			toolCallId: m.toolCallId,
			isError: m.isError,
			command: m.command,
			output: m.output,
			customType: m.customType,
		};
	}
	if (entry?.type === "custom_message") {
		return {
			role: "custom",
			customType: entry.customType,
			content: entry.content,
			display: entry.display,
			timestamp: entry.timestamp,
		};
	}
	return null;
}

export interface ReadTranscriptResult {
	available: boolean;
	reason?: string;
	run: AgentViewModel;
	messages: unknown[];
	offset: number;
	truncated: boolean;
}

export function readTranscript(id: string, fromOffset?: number): ReadTranscriptResult {
	const run = requireRun(id);
	const viewModel = toViewModel(run);
	if (run.runner === "durable") {
		return {
			available: false,
			reason: "durable runs keep their transcript in the pi-durable store",
			run: viewModel,
			messages: [],
			offset: 0,
			truncated: false,
		};
	}
	const file = findTranscriptFile(run.sessionDir, run.sessionId);
	if (!file) {
		return { available: false, reason: "transcript file not found", run: viewModel, messages: [], offset: 0, truncated: false };
	}

	let size: number;
	try {
		size = fs.statSync(file).size;
	} catch {
		return { available: false, reason: "transcript file not found", run: viewModel, messages: [], offset: 0, truncated: false };
	}

	// The caps (tail-seeking a huge file, capping message count) only apply to a genuine first
	// read; a resumed read always passes back the offset we previously handed out, which is never
	// 0 unless the whole transcript so far was empty.
	const isFirstRead = fromOffset === undefined || fromOffset === 0;
	let start = fromOffset ?? 0;
	let truncated = false;
	if (isFirstRead && size > MAX_FIRST_READ_BYTES) {
		start = size - MAX_FIRST_READ_BYTES;
		truncated = true;
	}
	if (start > size) start = size;

	let buf = Buffer.alloc(0);
	if (start < size) {
		const fd = fs.openSync(file, "r");
		try {
			buf = Buffer.alloc(size - start);
			fs.readSync(fd, buf, 0, buf.length, start);
		} finally {
			fs.closeSync(fd);
		}
	}

	// The first-read tail seek can land mid-line; drop that partial line by finding newlines in
	// the raw bytes, not the decoded string, so the byte offset we hand back lines up exactly with
	// what we skipped (a decoded-string search can't be translated back to a byte count once
	// multi-byte UTF-8 characters are involved).
	let from = 0;
	if (truncated) {
		const nl = buf.indexOf(0x0a);
		from = nl >= 0 ? nl + 1 : buf.length;
	}
	const lastNl = buf.lastIndexOf(0x0a);
	const end = lastNl >= from ? lastNl + 1 : from;
	const complete = buf.subarray(from, end).toString("utf-8");
	const newOffset = start + end;

	const messages: unknown[] = [];
	for (const line of complete.split("\n")) {
		if (!line.trim()) continue;
		let entry: any;
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}
		const msg = messageFromEntry(entry);
		if (msg !== null) messages.push(msg);
	}

	const messageCapped = isFirstRead && messages.length > MAX_MESSAGES_FIRST_READ;
	const capped = messageCapped ? messages.slice(-MAX_MESSAGES_FIRST_READ) : messages;
	return { available: true, run: viewModel, messages: capped, offset: newOffset, truncated: truncated || messageCapped };
}

function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException)?.code === "EPERM";
	}
}

export async function steerRun(id: string, message: string): Promise<{ ok: true; detail: string }> {
	const text = message.trim();
	if (text.length < 1 || text.length > MAX_MESSAGE_LEN) throw new AgentsError(400, "message must be 1..8000 characters");
	const run = requireRun(id);
	if (run.tier !== "lead") throw new AgentsError(400, "workers are steered through their lead");
	if (run.status !== "running") throw new AgentsError(409, "run is not running");

	if (run.runner === "durable") {
		const job = liveDurableJobs()?.get(run.sessionId);
		if (!job) throw new AgentsError(409, "durable run is not live in this process");
		await job.conversation.submit({ type: "input", content: text, whenBusy: "steer" }, job.context);
		return { ok: true, detail: "steered (durable)" };
	}

	if (run.pid === undefined || !isPidAlive(run.pid)) throw new AgentsError(409, "process is not running");
	postSteerMessage(run.sessionId, text);
	return { ok: true, detail: "steered" };
}

async function verifyAndKillPid(pid: number, sessionId: string): Promise<void> {
	let stdout: string;
	try {
		const result = await execFileAsync(
			"powershell.exe",
			["-NoProfile", "-NonInteractive", "-Command", `Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" | Select-Object -Expand CommandLine`],
			{ timeout: 10_000 },
		);
		stdout = result.stdout;
	} catch (err) {
		throw new AgentsError(409, `could not verify process: ${err instanceof Error ? err.message : String(err)}`);
	}
	if (!stdout.includes(sessionId)) throw new AgentsError(409, "process no longer belongs to this run");
	try {
		await execFileAsync("taskkill", ["/PID", String(pid), "/T", "/F"], { timeout: 10_000 });
	} catch (err) {
		throw new AgentsError(500, `failed to kill process: ${err instanceof Error ? err.message : String(err)}`);
	}
}

export async function abortRun(id: string): Promise<{ ok: true; detail: string }> {
	const run = requireRun(id);
	if (run.status !== "running") throw new AgentsError(409, "run is not running");

	const jobs = backgroundJobs();
	const job = jobs?.get(run.sessionId);
	if (job) {
		job.controller.abort();
		return { ok: true, detail: "aborted (background job)" };
	}

	if (run.runner === "durable") {
		const durable = liveDurableJobs()?.get(run.sessionId);
		if (!durable) throw new AgentsError(409, "durable run is not live in this process");
		await durable.conversation.abort(durable.context);
		return { ok: true, detail: "aborted (durable)" };
	}

	if (!Number.isInteger(run.pid)) throw new AgentsError(409, "no process recorded for this run");
	await verifyAndKillPid(run.pid as number, run.sessionId);
	markRunInterrupted(run.sessionId, { interruptedAt: new Date().toISOString() });
	return { ok: true, detail: "aborted (process killed)" };
}

function signature(runs: AgentViewModel[]): string {
	return runs.map((r) => `${r.id}:${r.status}:${r.finishedAt ?? ""}:${r.lastNoteAt ?? ""}:${r.lastActivityAt ?? ""}:${r.lastToolCall ?? ""}`).join("|");
}

export function startAgentsWatcher(onChange: (runs: AgentViewModel[]) => void): { stop(): void } {
	let lastSignature = "";
	const timer = setInterval(() => {
		const runs = listAgentRuns();
		const sig = signature(runs);
		if (sig === lastSignature) return;
		lastSignature = sig;
		onChange(runs);
	}, 1000);
	timer.unref();
	return {
		stop() {
			clearInterval(timer);
		},
	};
}
