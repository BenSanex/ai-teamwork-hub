/**
 * Subagent Tool - Delegate tasks to specialized agents
 *
 * Spawns a separate `pi` process for each subagent invocation,
 * giving it an isolated context window.
 *
 * Supports three modes:
 *   - Single: { agent: "name", task: "..." }
 *   - Parallel: { tasks: [{ agent: "name", task: "..." }, ...] }
 *   - Chain: { chain: [{ agent: "name", task: "... {previous} ..." }, ...] }
 *
 * Uses JSON mode to capture structured output from subagents.
 */

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolResult, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Message } from "@earendil-works/pi-ai";
import { StringEnum } from "@earendil-works/pi-ai";
import { CONFIG_DIR_NAME, type ExtensionAPI, getAgentDir, getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { type AgentConfig, type AgentScope, discoverAgents } from "./agents.ts";
import { type MailboxNote, postNote, postSteerMessage, watchDownInbox, watchMailbox } from "./mailbox.ts";
import {
	buildReattachArgs,
	buildSessionName,
	findRun,
	reopenRun,
	getSubagentSessionDir,
	isProcessAlive,
	findSessionFile,
	isProcessAliveBySessionId,
	LABEL_ENV_VAR,
	lastSessionActivity,
	listRuns,
	markRunInterrupted,
	MAX_EXPECT_WAIT_MINUTES,
	pruneRuns,
	recordRun,
	resolveWorkstreamLabel,
	ROOT_ID,
	ROOT_ID_ENV_VAR,
	RUN_ID_ENV_VAR,
	SELF_RUN_ID,
	setExpectWait,
	type SubagentRun,
	updateRunPid,
	updateRunStatus,
	writeAgentPrompt,
} from "./sessions.ts";
import { describeRun, reattachableRuns, SubagentTreeMonitor } from "./tree-widget.ts";

/**
 * Shared by the tool, which reports activity, and the TUI, which draws it.
 *
 * Kept on globalThis under a Symbol.for key, same reason as ROOT_ID and
 * BACKGROUND_JOBS_KEY: pi re-evaluates extensions on /reload, and
 * extensions/durable-subagent (a separate module) drives the same instance's
 * begin()/end() around its own in-process dispatches so one tree shows both.
 */
const TREE_MONITOR_KEY = Symbol.for("subagent.tree-monitor");
const treeMonitor: SubagentTreeMonitor = ((globalThis as any)[TREE_MONITOR_KEY] ??= new SubagentTreeMonitor());

/** Lets a run report its identity to the caller before it has produced output. */
interface RunHandle {
	run?: SubagentRun;
}

/**
 * Extension API handle, needed outside command scope so a background job can
 * deliver its result into the session long after the tool call returned.
 */
let extensionApi: ExtensionAPI | null = null;

/**
 * Background dispatches still running in this process.
 *
 * A backgrounded run outlives the tool call that started it, so it cannot use
 * the tool's AbortSignal: that signal belongs to a call which has already
 * resolved. Each job owns a controller instead, which `/agent-cancel` and
 * session shutdown can trigger.
 *
 * Kept on globalThis under a Symbol.for key, the same pattern sessions.ts uses
 * for ROOT_ID: pi re-evaluates extensions on /reload, and a fresh module-level
 * Map would orphan jobs dispatched before it, leaving the widget and
 * /agent-cancel blind to work that is still running.
 */
const BACKGROUND_JOBS_KEY = Symbol.for("subagent.background-jobs");
/** Session ids a resume has accepted but whose child has not spawned yet: closes the window in which two
 *  resumes arriving together would both pass the liveness check (the record's pid is only written at spawn). */
const resumesInFlight = new Set<string>();

const backgroundJobs: Map<string, { controller: AbortController; run: SubagentRun }> =
	((globalThis as any)[BACKGROUND_JOBS_KEY] ??= new Map());

/** Cap on the result text handed back to the model when a background job lands. */
const BACKGROUND_RESULT_CAP = 16 * 1024;

const MAX_PARALLEL_TASKS = 8;
const MAX_CONCURRENCY = 4;

/**
 * Delegation depth of this pi process.
 *
 * 0 = the interactive session (chief of staff), 1 = a lead running a project or
 * ticket, 2 = a worker. Propagated to children through the environment because
 * each subagent is a separate `pi` process with no other channel back to its
 * parent.
 */
const DEPTH_ENV_VAR = "PI_SUBAGENT_DEPTH";
const MAX_DEPTH = 2;

function getCurrentDepth(): number {
	const parsed = Number.parseInt(process.env[DEPTH_ENV_VAR] ?? "0", 10);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

// No import either way (see extensions/canvas's own USAGE_LIMITS_KEY/CANVAS_FEED_KEY for the same
// pattern): canvas registers this key only at depth 0, where it is loaded, and reads it back to
// log dispatch/steer/report_up/result events onto a card's timeline. Works fine without canvas.
const CANVAS_EVENTS_KEY = Symbol.for("pi.canvas");
interface CanvasEventsRegistry {
	addEvent(card: string, kind: string, text: string): void;
}
const CANVAS_EVENT_TEXT_CAP = 2000;

/** Best-effort: canvas may not be loaded, or may be mid-/reload. History is a convenience, never a reason to fail a dispatch. */
function recordCanvasEvent(card: string | undefined, kind: string, text: string): void {
	if (!card) return;
	try {
		const registry = (globalThis as any)[CANVAS_EVENTS_KEY] as CanvasEventsRegistry | undefined;
		registry?.addEvent(card, kind, text.length > CANVAS_EVENT_TEXT_CAP ? `${text.slice(0, CANVAS_EVENT_TEXT_CAP)}\u2026` : text);
	} catch {
		// best-effort; a bad registry entry must not break the dispatch it is trying to log
	}
}

const COLLAPSED_ITEM_COUNT = 10;
const PER_TASK_OUTPUT_CAP = 50 * 1024;

function formatTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	return `${(count / 1000000).toFixed(1)}M`;
}

function formatUsageStats(
	usage: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		cost: number;
		contextTokens?: number;
		turns?: number;
	},
	model?: string,
): string {
	const parts: string[] = [];
	if (usage.turns) parts.push(`${usage.turns} turn${usage.turns > 1 ? "s" : ""}`);
	if (usage.input) parts.push(`↑${formatTokens(usage.input)}`);
	if (usage.output) parts.push(`↓${formatTokens(usage.output)}`);
	if (usage.cacheRead) parts.push(`R${formatTokens(usage.cacheRead)}`);
	if (usage.cacheWrite) parts.push(`W${formatTokens(usage.cacheWrite)}`);
	if (usage.cost) parts.push(`$${usage.cost.toFixed(4)}`);
	if (usage.contextTokens && usage.contextTokens > 0) {
		parts.push(`ctx:${formatTokens(usage.contextTokens)}`);
	}
	if (model) parts.push(model);
	return parts.join(" ");
}

function formatToolCall(
	toolName: string,
	args: Record<string, unknown>,
	themeFg: (color: any, text: string) => string,
): string {
	const shortenPath = (p: string) => {
		const home = os.homedir();
		return p.startsWith(home) ? `~${p.slice(home.length)}` : p;
	};

	switch (toolName) {
		case "bash": {
			const command = (args.command as string) || "...";
			const preview = command.length > 60 ? `${command.slice(0, 60)}...` : command;
			return themeFg("muted", "$ ") + themeFg("toolOutput", preview);
		}
		case "read": {
			const rawPath = (args.file_path || args.path || "...") as string;
			const filePath = shortenPath(rawPath);
			const offset = args.offset as number | undefined;
			const limit = args.limit as number | undefined;
			let text = themeFg("accent", filePath);
			if (offset !== undefined || limit !== undefined) {
				const startLine = offset ?? 1;
				const endLine = limit !== undefined ? startLine + limit - 1 : "";
				text += themeFg("warning", `:${startLine}${endLine ? `-${endLine}` : ""}`);
			}
			return themeFg("muted", "read ") + text;
		}
		case "write": {
			const rawPath = (args.file_path || args.path || "...") as string;
			const filePath = shortenPath(rawPath);
			const content = (args.content || "") as string;
			const lines = content.split("\n").length;
			let text = themeFg("muted", "write ") + themeFg("accent", filePath);
			if (lines > 1) text += themeFg("dim", ` (${lines} lines)`);
			return text;
		}
		case "edit": {
			const rawPath = (args.file_path || args.path || "...") as string;
			return themeFg("muted", "edit ") + themeFg("accent", shortenPath(rawPath));
		}
		case "ls": {
			const rawPath = (args.path || ".") as string;
			return themeFg("muted", "ls ") + themeFg("accent", shortenPath(rawPath));
		}
		case "find": {
			const pattern = (args.pattern || "*") as string;
			const rawPath = (args.path || ".") as string;
			return themeFg("muted", "find ") + themeFg("accent", pattern) + themeFg("dim", ` in ${shortenPath(rawPath)}`);
		}
		case "grep": {
			const pattern = (args.pattern || "") as string;
			const rawPath = (args.path || ".") as string;
			return (
				themeFg("muted", "grep ") +
				themeFg("accent", `/${pattern}/`) +
				themeFg("dim", ` in ${shortenPath(rawPath)}`)
			);
		}
		default: {
			const argsStr = JSON.stringify(args);
			const preview = argsStr.length > 50 ? `${argsStr.slice(0, 50)}...` : argsStr;
			return themeFg("accent", toolName) + themeFg("dim", ` ${preview}`);
		}
	}
}

interface UsageStats {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	contextTokens: number;
	turns: number;
}

interface SingleResult {
	agent: string;
	agentSource: "user" | "project" | "unknown";
	task: string;
	exitCode: number;
	messages: Message[];
	stderr: string;
	usage: UsageStats;
	model?: string;
	stopReason?: string;
	errorMessage?: string;
	step?: number;
	/** Set once the run has a persistent session you can reattach to. */
	sessionId?: string;
	sessionName?: string;
}

interface SubagentDetails {
	mode: "single" | "parallel" | "chain";
	agentScope: AgentScope;
	projectAgentsDir: string | null;
	results: SingleResult[];
}

function getFinalOutput(messages: Message[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg.role === "assistant") {
			for (const part of msg.content) {
				if (part.type === "text") return part.text;
			}
		}
	}
	return "";
}

function isFailedResult(result: SingleResult): boolean {
	return result.exitCode !== 0 || result.stopReason === "error" || result.stopReason === "aborted";
}

/**
 * pi prints this warning on every fresh run (--session-id with no file on disk yet), so it is in nearly every
 * child's stderr and says nothing about why a run died. Strip it and keep the tail of what is left.
 */
function meaningfulStderr(stderr: string): string {
	const lines = stderr
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter((l) => l && !/^Warning: No project session found with id /.test(l));
	return lines.slice(-10).join("\n");
}

function getResultOutput(result: SingleResult): string {
	if (isFailedResult(result)) {
		return (
			result.errorMessage ||
			meaningfulStderr(result.stderr) ||
			getFinalOutput(result.messages) ||
			(result.exitCode !== 0 ? `pi exited with code ${result.exitCode} and printed no error` : "(no output)")
		);
	}
	return getFinalOutput(result.messages) || "(no output)";
}

function truncateParallelOutput(output: string): string {
	const byteLength = Buffer.byteLength(output, "utf8");
	if (byteLength <= PER_TASK_OUTPUT_CAP) return output;

	let truncated = output.slice(0, PER_TASK_OUTPUT_CAP);
	while (Buffer.byteLength(truncated, "utf8") > PER_TASK_OUTPUT_CAP) {
		truncated = truncated.slice(0, -1);
	}
	return `${truncated}\n\n[Output truncated: ${byteLength - Buffer.byteLength(truncated, "utf8")} bytes omitted. Full output preserved in tool details.]`;
}

type DisplayItem = { type: "text"; text: string } | { type: "toolCall"; name: string; args: Record<string, any> };

function getDisplayItems(messages: Message[]): DisplayItem[] {
	const items: DisplayItem[] = [];
	for (const msg of messages) {
		if (msg.role === "assistant") {
			for (const part of msg.content) {
				if (part.type === "text") items.push({ type: "text", text: part.text });
				else if (part.type === "toolCall") items.push({ type: "toolCall", name: part.name, args: part.arguments });
			}
		}
	}
	return items;
}

async function mapWithConcurrencyLimit<TIn, TOut>(
	items: TIn[],
	concurrency: number,
	fn: (item: TIn, index: number) => Promise<TOut>,
): Promise<TOut[]> {
	if (items.length === 0) return [];
	const limit = Math.max(1, Math.min(concurrency, items.length));
	const results: TOut[] = new Array(items.length);
	let nextIndex = 0;
	const workers = new Array(limit).fill(null).map(async () => {
		while (true) {
			const current = nextIndex++;
			if (current >= items.length) return;
			results[current] = await fn(items[current], current);
		}
	});
	await Promise.all(workers);
	return results;
}

function getPiInvocation(args: string[]): { command: string; args: string[] } {
	// Workhub hosts pi in-process, so process.argv[1] is the host script, not the pi CLI.
	const cliOverride = process.env.PI_SUBAGENT_PI_CLI;
	if (cliOverride && fs.existsSync(cliOverride)) return { command: process.execPath, args: [cliOverride, ...args] };
	const currentScript = process.argv[1];
	const isBunVirtualScript = currentScript?.startsWith("/$bunfs/root/");
	if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...args] };
	}

	const execName = path.basename(process.execPath).toLowerCase();
	const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);
	if (!isGenericRuntime) {
		return { command: process.execPath, args };
	}

	return { command: "pi", args };
}

type OnUpdateCallback = (partial: AgentToolResult<SubagentDetails>) => void;

interface DispatchDefaults {
	model?: string;
	thinkingLevel?: ThinkingLevel;
	/** Workstream label shared by every run in this dispatch. */
	label: string;
	/** Previous run to continue instead of starting a fresh session. */
	resume?: SubagentRun | null;
}

/**
 * Wrapper that keeps the live tree widget in step with in-flight dispatches.
 *
 * Separate from the implementation so the accounting cannot be skipped by an
 * early return or a throw on any of the paths below.
 */
async function runSingleAgent(
	defaultCwd: string,
	dispatchDefaults: DispatchDefaults,
	agents: AgentConfig[],
	agentName: string,
	task: string,
	cwd: string | undefined,
	step: number | undefined,
	signal: AbortSignal | undefined,
	onUpdate: OnUpdateCallback | undefined,
	makeDetails: (results: SingleResult[]) => SubagentDetails,
	handle?: RunHandle,
): Promise<SingleResult> {
	treeMonitor.begin();
	try {
		return await runSingleAgentInner(
			defaultCwd,
			dispatchDefaults,
			agents,
			agentName,
			task,
			cwd,
			step,
			signal,
			onUpdate,
			makeDetails,
			handle,
		);
	} finally {
		treeMonitor.end();
	}
}

async function runSingleAgentInner(
	defaultCwd: string,
	dispatchDefaults: DispatchDefaults,
	agents: AgentConfig[],
	agentName: string,
	task: string,
	cwd: string | undefined,
	step: number | undefined,
	signal: AbortSignal | undefined,
	onUpdate: OnUpdateCallback | undefined,
	makeDetails: (results: SingleResult[]) => SubagentDetails,
	handle?: RunHandle,
): Promise<SingleResult> {
	const agent = agents.find((a) => a.name === agentName);

	if (agent && agent.tier === "lead" && getCurrentDepth() >= 1) {
		return {
			agent: agentName,
			agentSource: agent.source,
			task,
			exitCode: 1,
			messages: [],
			stderr:
				`"${agentName}" is a lead agent and cannot be dispatched from another lead. ` +
				`Delegate to a worker agent instead, or hand this back to the top-level session.`,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
			step,
		};
	}

	if (!agent) {
		const available = agents.map((a) => `"${a.name}"`).join(", ") || "none";
		return {
			agent: agentName,
			agentSource: "unknown",
			task,
			exitCode: 1,
			messages: [],
			stderr: `Unknown agent: "${agentName}". Available agents: ${available}.`,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
			step,
		};
	}

	// Persistent session rather than --no-session: this is what makes the run
	// reattachable afterwards. The id is generated here so it can be recorded
	// without parsing it back out of the child's output.
	const resume = dispatchDefaults.resume ?? null;
	// A resumed pi compares the session's recorded cwd with the process cwd and,
	// on mismatch, asks on stdin whether to fork. Stdin is ignored here, so it
	// reads EOF and exits silently. Default to the run's own cwd to avoid that.
	const runCwd = cwd ?? resume?.cwd ?? defaultCwd;
	const sessionId = resume?.sessionId ?? randomUUID();
	const sessionDir = resume?.sessionDir ?? getSubagentSessionDir();
	const sessionName = resume?.sessionName ?? buildSessionName(dispatchDefaults.label, agentName, listRuns(200));

	// Resuming points at an existing file, so it takes --session and must not
	// re-name it; a fresh run mints the id itself with --session-id. The real
	// file path is passed when found: a bare id is matched on header id and
	// filtered by cwd, so a mismatch fails or starts a new session.
	const args: string[] = resume
		? ["--mode", "json", "-p", "--session-dir", sessionDir, "--session", findSessionFile(sessionDir, sessionId) ?? sessionId]
		: ["--mode", "json", "-p", "--session-dir", sessionDir, "--session-id", sessionId, "--name", sessionName];
	const inheritsDispatchConfig = !agent.model;
	const model = agent.model ?? dispatchDefaults.model;
	if (model) args.push("--model", model);
	if (inheritsDispatchConfig && dispatchDefaults.thinkingLevel) {
		args.push("--thinking", dispatchDefaults.thinkingLevel);
	}
	if (agent.tools && agent.tools.length > 0) args.push("--tools", agent.tools.join(","));

	const currentResult: SingleResult = {
		agent: agentName,
		agentSource: agent.source,
		task,
		exitCode: 0,
		messages: [],
		stderr: "",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
		model,
		step,
		sessionId,
		sessionName,
	};

	const emitUpdate = () => {
		if (onUpdate) {
			onUpdate({
				content: [{ type: "text", text: getFinalOutput(currentResult.messages) || "(running...)" }],
				details: makeDetails([currentResult]),
			});
		}
	};

	// Stable location rather than a temp file: a reattached session has to be
	// able to re-apply this prompt, so it must outlive the run.
	let promptPath: string | null = null;

	if (agent.systemPrompt.trim()) {
		promptPath = writeAgentPrompt(agent.name, agent.systemPrompt);
		args.push("--append-system-prompt", promptPath);
	}

	if (resume) {
		// Reuse the existing record so the tree shows one continuing agent rather
		// than a duplicate node.
		reopenRun(sessionId);
		// Drop the old pid: finalizeBackgroundJob compares it with the record's pid to spot a superseded
		// attempt, and it is replaced by the new child's pid right after spawn.
		if (handle) handle.run = { ...resume, status: "running", pid: undefined };
	}

	const runRecord: SubagentRun = {
		sessionId,
		sessionName,
		sessionDir,
		agent: agentName,
		label: dispatchDefaults.label,
		task,
		cwd: runCwd,
		promptPath,
		model,
		tools: agent.tools,
		tier: agent.tier,
		depth: getCurrentDepth() + 1,
		startedAt: new Date().toISOString(),
		status: "running",
		parentRunId: SELF_RUN_ID,
		rootId: ROOT_ID,
	};
	if (!resume) {
		recordRun(runRecord);
		// Lets a background dispatch name the run in its immediate reply, before
		// the child has produced any output.
		if (handle) handle.run = runRecord;
	}
	// Card history only tracks what the chief of staff itself dispatches/resumes (depth 0): a lead
	// dispatching its own workers runs in a separate depth-1 process where canvas is never loaded.
	if (getCurrentDepth() === 0) recordCanvasEvent(dispatchDefaults.label, resume ? "resume" : "dispatch", task);

	args.push(`Task: ${task}`);
	let wasAborted = false;
	let spawnedPid: number | undefined;

	const exitCode = await new Promise<number>((resolve) => {
		const invocation = getPiInvocation(args);
		const proc = spawn(invocation.command, invocation.args, {
			cwd: runCwd,
			shell: false,
			stdio: ["ignore", "pipe", "pipe"],
			env: {
				...process.env,
				[DEPTH_ENV_VAR]: String(getCurrentDepth() + 1),
				[LABEL_ENV_VAR]: dispatchDefaults.label,
				// The child adopts this as its own id, so its dispatches record
				// themselves as our grandchildren rather than as new roots.
				[RUN_ID_ENV_VAR]: sessionId,
				[ROOT_ID_ENV_VAR]: ROOT_ID,
			},
		});
		updateRunPid(sessionId, proc.pid);
		spawnedPid = proc.pid;
		resumesInFlight.delete(sessionId);
		if (handle?.run) handle.run = { ...handle.run, pid: proc.pid };
		let buffer = "";

		const processLine = (line: string) => {
			if (!line.trim()) return;
			let event: any;
			try {
				event = JSON.parse(line);
			} catch {
				return;
			}

			if (event.type === "message_end" && event.message) {
				const msg = event.message as Message;
				currentResult.messages.push(msg);

				if (msg.role === "assistant") {
					currentResult.usage.turns++;
					const usage = msg.usage;
					if (usage) {
						currentResult.usage.input += usage.input || 0;
						currentResult.usage.output += usage.output || 0;
						currentResult.usage.cacheRead += usage.cacheRead || 0;
						currentResult.usage.cacheWrite += usage.cacheWrite || 0;
						currentResult.usage.cost += usage.cost?.total || 0;
						currentResult.usage.contextTokens = usage.totalTokens || 0;
					}
					if (!currentResult.model && msg.model) currentResult.model = msg.model;
					if (msg.stopReason) currentResult.stopReason = msg.stopReason;
					if (msg.errorMessage) currentResult.errorMessage = msg.errorMessage;
				}
				emitUpdate();
			}

			if (event.type === "tool_result_end" && event.message) {
				currentResult.messages.push(event.message as Message);
				emitUpdate();
			}
		};

		proc.stdout.on("data", (data) => {
			buffer += data.toString();
			const lines = buffer.split("\n");
			buffer = lines.pop() || "";
			for (const line of lines) processLine(line);
		});

		proc.stderr.on("data", (data) => {
			currentResult.stderr += data.toString();
		});

		proc.on("close", (code) => {
			if (buffer.trim()) processLine(buffer);
			resolve(code ?? 0);
		});

		proc.on("error", () => {
			resolve(1);
		});

		if (signal) {
			const killProc = () => {
				wasAborted = true;
				proc.kill("SIGTERM");
				setTimeout(() => {
					if (!proc.killed) proc.kill("SIGKILL");
				}, 5000);
			};
			if (signal.aborted) killProc();
			else signal.addEventListener("abort", killProc, { once: true });
		}
	});

	currentResult.exitCode = exitCode;
	// A newer resume of this session rewrites the record's pid. If it has moved on, this exit is a superseded
	// process (killed so the session could be resumed): it must not flip the live run's record to failed.
	const recordedPid = findRun(sessionId)?.pid;
	const superseded = recordedPid !== undefined && spawnedPid !== undefined && recordedPid !== spawnedPid;
	if (!superseded) updateRunStatus(sessionId, exitCode === 0 && !wasAborted ? "done" : "failed");
	// Covers both foreground and background dispatches: a backgrounded job still awaits this same
	// function, so its process exit lands here exactly once, same as a foreground one.
	if (getCurrentDepth() === 0 && !wasAborted && !superseded) {
		recordCanvasEvent(dispatchDefaults.label, "result", getFinalOutput(currentResult.messages) || "(no output)");
	}
	if (wasAborted) throw new Error("Subagent was aborted");
	return currentResult;
}

const TaskItem = Type.Object({
	agent: Type.String({ description: "Name of the agent to invoke" }),
	task: Type.String({ description: "Task to delegate to the agent" }),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
});

const ChainItem = Type.Object({
	agent: Type.String({ description: "Name of the agent to invoke" }),
	task: Type.String({ description: "Task with optional {previous} placeholder for prior output" }),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
});

const AgentScopeSchema = StringEnum(["user", "project", "both"] as const, {
	description: 'Which agent directories to use. Default: "user". Use "both" to include project-local agents.',
	default: "user",
});

const SubagentParams = Type.Object({
	agent: Type.Optional(Type.String({ description: "Name of the agent to invoke (for single mode)" })),
	task: Type.Optional(Type.String({ description: "Task to delegate (for single mode)" })),
	tasks: Type.Optional(Type.Array(TaskItem, { description: "Array of {agent, task} for parallel execution" })),
	chain: Type.Optional(Type.Array(ChainItem, { description: "Array of {agent, task} for sequential execution" })),
	agentScope: Type.Optional(AgentScopeSchema),
	confirmProjectAgents: Type.Optional(
		Type.Boolean({ description: "Prompt before running project-local agents. Default: true.", default: true }),
	),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process (single mode)" })),
	label: Type.Optional(
		Type.String({
			description:
				"Workstream this dispatch belongs to, usually a ticket key such as TASK-2513. " +
				"Names the resulting sessions <label>-<agent> so a ticket's runs group together. " +
				"Inferred from the task text when omitted, and always inherited when already inside a workstream.",
		}),
	),
	resume: Type.Optional(
		Type.String({
			description:
				"Continue a previous run instead of starting fresh. Accepts its session name (as shown by /agent) " +
				"or session id. The agent keeps its full prior context, so the task should be a continuation " +
				"instruction rather than a restatement of the original brief. Single-agent mode only.",
		}),
	),
	background: Type.Optional(
		Type.Boolean({
			description:
				"Return immediately instead of waiting for the agent to finish, so the user can keep talking. " +
				"The result is delivered into the conversation when the agent lands. " +
				"Single and parallel modes honour it; chain mode always runs in the foreground. In parallel mode each task " +
				"is its own background job and its result arrives separately. " +
				"Defaults to true when any agent is a lead and false when all are workers.",
		}),
	),
});

const RESTART_RECOVERY_DONE_KEY = Symbol.for("subagent.restart-recovery-done");

/**
 * On restart, every process-based run still recorded running was either dispatched by this very pi process (so it
 * is genuinely still going) or belonged to one that is now gone, in which case its child pi -p died with it and
 * nothing will ever update its status. Mark the latter interrupted and tell the chief of staff once.
 *
 * Runs once per process (guarded by a globalThis flag, same pattern as ROOT_ID), not once per /reload.
 *
 * A record with a pid is checked directly (isProcessAlive). A record with no pid (dispatched before that field
 * existed - this is how TASK-2586's lead died silently: no pid, the old code just skipped it) falls back to
 * isProcessAliveBySessionId: the spawned child always carries its session id on its own command line, so a
 * process listing substring search stands in for the pid check. That check can itself fail (permissions, a
 * missing tool) - "unverified" is reported too, never silently dropped, but never marked interrupted either:
 * the whole point is not to guess.
 */
function recoverInterruptedProcessRuns(pi: ExtensionAPI): void {
	if ((globalThis as any)[RESTART_RECOVERY_DONE_KEY]) return;
	(globalThis as any)[RESTART_RECOVERY_DONE_KEY] = true;

	const interruptedAt = new Date().toISOString();
	const interrupted: Array<{ run: SubagentRun; lastActivityAt?: string; lastToolCall?: string }> = [];
	const unverified: SubagentRun[] = [];

	for (const run of listRuns(500)) {
		if (run.status !== "running") continue;
		if (run.runner === "durable") continue;

		let dead: boolean;
		if (run.pid !== undefined) {
			dead = !isProcessAlive(run.pid);
		} else {
			const verdict = isProcessAliveBySessionId(run.sessionId);
			if (verdict === "unverified") {
				unverified.push(run);
				continue;
			}
			dead = verdict === "dead";
		}
		if (!dead) continue;

		const activity = lastSessionActivity(run.sessionDir, run.sessionId);
		markRunInterrupted(run.sessionId, { interruptedAt, ...activity });
		interrupted.push({ run, ...activity });
	}

	if (interrupted.length === 0 && unverified.length === 0) return;

	const lines = interrupted.map(({ run, lastActivityAt, lastToolCall }) => {
		const who = run.label ? `${run.label} (${run.sessionName})` : run.sessionName;
		const activityPart = lastActivityAt ? `, last activity ${lastActivityAt}` : "";
		const toolPart = lastToolCall ? `, last tool call: ${lastToolCall}` : "";
		return `- ${who}${activityPart}${toolPart}. Resume with subagent({ resume: "${run.sessionName}", task: "..." }).`;
	});
	const unverifiedLines = unverified.map(
		(run) => `- ${run.label ? `${run.label} (${run.sessionName})` : run.sessionName}: unverified (could not check if its process is still alive).`,
	);

	const parts: string[] = [];
	if (interrupted.length > 0) {
		parts.push(
			`${interrupted.length} run${interrupted.length > 1 ? "s" : ""} had no live process behind their "running" record ` +
				`and ${interrupted.length > 1 ? "were" : "was"} marked interrupted:\n${lines.join("\n")}`,
		);
	}
	if (unverified.length > 0) {
		parts.push(
			`${unverified.length} record${unverified.length > 1 ? "s" : ""} with no pid on file could not be checked (liveness check failed) ` +
				`and ${unverified.length > 1 ? "were" : "was"} left as "running" rather than guessed at:\n${unverifiedLines.join("\n")}`,
		);
	}

	// pi.sendMessage() can reject asynchronously (e.g. a prompt already queued at process start races
	// session_start) rather than throwing synchronously, so a plain try/catch around the call would not
	// catch it. Wrap in Promise.resolve().catch() either way: the records are already marked regardless of
	// whether this notice lands, so a lost notice here only means a quieter startup, never stale data.
	Promise.resolve()
		.then(() =>
			pi.sendMessage(
				{
					customType: "subagent-restart-recovery",
					content: `pi restarted.\n\n${parts.join("\n\n")}`,
					display: true,
				},
				{ deliverAs: "followUp", triggerTurn: true },
			),
		)
		.catch(() => {
			// No session to notify yet (or it is mid-turn with no queue slot available right now); the records
			// are still marked, so the next status check still shows it.
		});
}

/** Outcome of a steer attempt: what both the steer_subagent tool and the workhub.subagent registry report back. */
interface SteerOutcome {
	ok: boolean;
	reason?: string;
	/** Set on success for a non-durable run whose liveness could not be confirmed (see isProcessAliveBySessionId). */
	unverified?: boolean;
}

/**
 * Pid of the spawned child still running this run (0 when only a command-line search found it), or null.
 * Uses the record's pid when it has one, else a command-line search for the session id; an unverifiable check
 * counts as not alive so a resume is never blocked on a guess.
 */
function liveSpawnedPid(run: SubagentRun): number | null {
	if (run.pid !== undefined) return isProcessAlive(run.pid) ? run.pid : null;
	return isProcessAliveBySessionId(run.sessionId) === "alive" ? 0 : null;
}

/**
 * Shared by the steer_subagent tool and the workhub.subagent registry (see CANVAS_EVENTS_KEY-style
 * registration below): push a message into a lead that is still running, the same way the user can
 * queue a message to the root session mid-turn. Never throws; failures come back as { ok: false }.
 */
async function trySteer(run: SubagentRun, message: string): Promise<SteerOutcome> {
	const trimmed = message.trim();
	if (run.runner === "durable") {
		// A durable lead runs in-process, in this same pi, rather than as a
		// child pi process with its own down-inbox. Reach it through the
		// live-conversation registry extensions/durable-subagent keeps on
		// globalThis (see that file's LIVE_JOBS_KEY), not postSteerMessage.
		const liveJobs = (globalThis as any)[Symbol.for("durable-subagent.live-jobs")] as
			| Map<string, { conversation: { submit: (draft: unknown, context: unknown) => Promise<unknown> }; context: unknown }>
			| undefined;
		const job = liveJobs?.get(run.sessionId);
		if (!job) {
			return {
				ok: false,
				reason:
					`"${run.sessionName}" is not live in this pi process (status: ${run.status}). ` +
					"A durable run only accepts steering while its own dispatch is still in flight here; " +
					"restart it with durable_subagent and resume instead.",
			};
		}
		try {
			// pi-durable admits this at once; the Claude Agent SDK provider behind it has no
			// mid-stream interrupt (see pi-durable-lab/bridge/README.md "Differences from
			// pi-claude-bridge"), so in practice it lands at the next turn boundary rather than
			// inside whatever tool call is running right now.
			await job.conversation.submit({ type: "input", content: trimmed, whenBusy: "steer" }, job.context);
		} catch (err) {
			return { ok: false, reason: `Failed to queue message for ${run.sessionName}: ${err instanceof Error ? err.message : String(err)}` };
		}
		return { ok: true };
	}
	if (run.status !== "running") {
		return {
			ok: false,
			reason: `"${run.sessionName}" is not currently running (status: ${run.status}). Nobody would read this message; use subagent with resume instead.`,
		};
	}
	// A record's `pid` is only known for runs dispatched after that field existed (see updateRunPid); an
	// older record with none falls back to a session-id-in-command-line search (isProcessAliveBySessionId) -
	// the same fallback restart recovery uses - rather than optimistically queuing into what might be nothing.
	let deadReason: string | null = null;
	let unverified = false;
	if (run.pid !== undefined) {
		if (!isProcessAlive(run.pid)) deadReason = `no live process (pid ${run.pid} is dead)`;
	} else {
		const verdict = isProcessAliveBySessionId(run.sessionId);
		if (verdict === "dead") deadReason = "no live process (no pid on record, and no process command line carries its session id)";
		else if (verdict === "unverified") unverified = true;
	}
	if (deadReason) {
		return {
			ok: false,
			reason:
				`"${run.sessionName}" has ${deadReason}, even though its record still says "running". ` +
				"Nothing would read this message. Use subagent with resume instead, or wait for restart recovery to mark it interrupted.",
		};
	}
	postSteerMessage(run.sessionId, trimmed);
	return { ok: true, unverified };
}

export default function (pi: ExtensionAPI) {
	extensionApi = pi;
	const depth = getCurrentDepth();

	// Workers are leaves. Withholding the tool entirely is what caps the tree at
	// two layers: a depth-2 process has no way to spawn a depth-3 one.
	if (depth >= MAX_DEPTH) return;

	// Leads get a one-way channel up to the chief of staff. Workers do not: a
	// worker's progress is the lead's business, and the lead is right there.
	if (depth === 1) {
		pi.registerTool({
			name: "report_up",
			label: "Report up",
			description: [
				"Send a short progress note to the chief of staff without ending your turn. It is relayed to the user's phone,",
				"so keep it to one or two sentences: what just happened, what you are doing next. Use it at real milestones",
				"(recon done, code written, tests green or red, PR opened) or when scope shifts. Do not use it to ask a",
				"question: nothing comes back. If you need a decision, finish your turn with Status: blocked and the question;",
				"the chief of staff will resume you with the answer.",
			].join(" "),
			parameters: Type.Object({
				message: Type.String({ description: "One or two sentences. No logs, no diffs." }),
			}),
			execute: async (_toolCallId, params) => {
				const runId = process.env[RUN_ID_ENV_VAR] ?? "unknown";
				const run = runId !== "unknown" ? findRun(runId) : null;
				const note: MailboxNote = {
					runId,
					sessionName: run?.sessionName ?? runId,
					label: process.env[LABEL_ENV_VAR] ?? run?.label ?? "",
					message: params.message.trim(),
					createdAt: new Date().toISOString(),
				};
				postNote(note);
				return {
					content: [{ type: "text", text: "Note sent to the chief of staff. Keep going." }],
					details: note,
				};
			},
		});
	}

	// Downward counterpart to report_up, available only at the root: push a
	// message into a lead that is still running, instead of killing and
	// resuming it. Workers are not addressable here; they are a lead's own
	// business, and the lead is right there to redirect them.
	if (depth === 0) {
		pi.registerTool({
			name: "steer_subagent",
			label: "Steer subagent",
			description: [
				"Push a message into a lead that is still running, delivered mid-run the same way a queued",
				"message reaches you. Target is a session name (as shown in run records, e.g.",
				'"LS-ENCRYPTION-project-lead-2") or a session id. If the target is not currently running,',
				'use subagent with resume instead of this tool.',
			].join(" "),
			parameters: Type.Object({
				target: Type.String({ description: "Session name or session id of the running lead to steer." }),
				message: Type.String({ description: "Message to inject into the lead's run." }),
			}),
			execute: async (_toolCallId, params) => {
				const run = findRun(params.target);
				if (!run) {
					return {
						content: [{ type: "text", text: `No recorded run matches "${params.target}".` }],
						isError: true,
					};
				}
				if (run.tier !== "lead") {
					return {
						content: [
							{
								type: "text",
								text: `"${run.sessionName}" is a worker, not a lead. Steer the lead that owns it instead.`,
							},
						],
						isError: true,
					};
				}
				const outcome = await trySteer(run, params.message);
				if (!outcome.ok) {
					return { content: [{ type: "text", text: outcome.reason! }], isError: true };
				}
				recordCanvasEvent(run.label, "steer", params.message);
				if (run.runner === "durable") {
					return {
						content: [
							{
								type: "text",
								text:
									`Queued for ${run.sessionName}. Note: delivery waits for the current turn boundary, not a true ` +
									"mid-stream interrupt (the durable Claude provider does not support one).",
							},
						],
					};
				}
				return {
					content: [
						{
							type: "text",
							text: outcome.unverified
								? `Queued for ${run.sessionName} (unverified: could not confirm its process is still alive, so this may not be read).`
								: `Queued for ${run.sessionName}.`,
						},
					],
				};
			},
		});

		// Lets a Workhub card note reach the card's running lead through the exact mechanism this tool
		// uses, without canvas importing subagent's process-spawning internals (see canvas/state.ts's
		// own WORKHUB_SUBAGENT_KEY read). Deliberately does not call recordCanvasEvent for "steer": a
		// note delivered this way is already recorded as its own "note" event with who it went to.
		const WORKHUB_SUBAGENT_KEY = Symbol.for("workhub.subagent");
		(globalThis as any)[WORKHUB_SUBAGENT_KEY] = {
			async steer(sessionName: string, message: string): Promise<SteerOutcome> {
				const run = findRun(sessionName);
				if (!run) return { ok: false, reason: `No recorded run matches "${sessionName}".` };
				if (run.tier !== "lead") return { ok: false, reason: `"${run.sessionName}" is a worker, not a lead.` };
				return trySteer(run, message);
			},
		};
	}

	const tierGuidance =
		depth === 0
			? "You are the chief of staff. Delegate each project or ticket to a lead agent, which runs it end to end and delegates to its own workers. Prefer dispatching leads over workers directly."
			: "You are a lead running one project or ticket. Delegate implementation, testing, and review to worker agents. You cannot dispatch another lead. " +
				"You may receive steering messages from the chief of staff mid-run; treat them as updated instructions.";

	if (SELF_RUN_ID) {
		pi.registerTool({
			name: "expect_wait",
			label: "Expect wait",
			description: [
				"Tell the watchdog you expect to go quiet for a while (a long build, a VM boot, a slow download)",
				"so it does not mistake the pause for a stall and alert the chief of staff.",
				`Minutes are clamped to 1-${MAX_EXPECT_WAIT_MINUTES}. Call it again to extend or shorten the window.`,
			].join(" "),
			parameters: Type.Object({
				minutes: Type.Number({ description: `How long to expect silence for, in minutes (1-${MAX_EXPECT_WAIT_MINUTES}).` }),
				reason: Type.String({ description: "One line: what you're waiting on." }),
			}),
			execute: async (_toolCallId, params) => {
				const until = setExpectWait(SELF_RUN_ID!, params.minutes);
				return until
					? { content: [{ type: "text", text: `Watchdog will stay quiet about this run until ${until} (${params.reason}).` }] }
					: { content: [{ type: "text", text: "Could not record the expected wait (no run record for this session)." }], isError: true };
			},
		});
	}

	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description: [
			"Delegate tasks to specialized subagents with isolated context.",
			"Modes: single (agent + task), parallel (tasks array), chain (sequential with {previous} placeholder).",
			"Single and parallel modes can run in the background (`background`, default true when any agent is a lead); chain is always foreground.",
			tierGuidance,
			`Default agent scope is "user" (from ${path.join(getAgentDir(), "agents")} and ~/.claude/agents).`,
			`To enable project-local agents in ${CONFIG_DIR_NAME}/agents or .claude/agents, set agentScope: "both" (or "project").`,
		].join(" "),
		parameters: SubagentParams,

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			// Checked first, before resume lookup: a fresh dispatch and a resume both start new
			// work against the 5h window. Steering an already-running lead (steer_subagent) does
			// not go through here and is still allowed while blocked. If extensions/budget-guard
			// isn't loaded, or this process is itself a subagent (depth > 0), the guard is absent
			// or a no-op and dispatch proceeds unchanged.
			const budgetGuard = (globalThis as any)[Symbol.for("pi.budget-guard")] as
				| { check(kind: "dispatch" | "resume"): Promise<{ ok: boolean; reason?: string; fiveHour: number | null; resetsAt: string | null }> }
				| undefined;
			if (budgetGuard) {
				const verdict = await budgetGuard.check(params.resume ? "resume" : "dispatch");
				if (!verdict.ok) {
					return {
						content: [
							{
								type: "text",
								text: `budget guard: ${verdict.reason}; dispatch refused. Run budget_status, or set PI_BUDGET_BLOCK higher.`,
							},
						],
						isError: true,
					};
				}
			}

			const agentScope: AgentScope = params.agentScope ?? "user";
			// One label per dispatch, derived from whichever task text is present.
			// Inside a workstream this resolves to the inherited value regardless.
			const labelSource = params.task ?? params.tasks?.[0]?.task ?? params.chain?.[0]?.task ?? "";

			// A resumed run keeps its original label and name, so the tree stays
			// grouped under the workstream it already belonged to.
			const resume = params.resume ? findRun(params.resume) : null;
			if (params.resume && !resume) {
				return {
					content: [{ type: "text", text: `No recorded run matches "${params.resume}".` }],
					isError: true,
				};
			}

			if (resume && resume.runner !== "durable") {
				const alivePid = liveSpawnedPid(resume);
				if (alivePid !== null || resumesInFlight.has(resume.sessionId)) {
					const where = alivePid ? `still running (pid ${alivePid})` : "still running or already being resumed";
					let steered = false;
					if (params.task?.trim()) {
						postSteerMessage(resume.sessionId, params.task.trim());
						steered = true;
					}
					// A live process under a record that says otherwise (marked failed or interrupted) is still the
					// same run; show it as running again so the tree and the watchdog stop treating it as dead.
					if (alivePid !== null && resume.status !== "running") reopenRun(resume.sessionId);
					return {
						content: [
							{
								type: "text",
								text:
									`${resume.sessionName} is ${where}; not spawning a second process on its session.` +
									(steered
										? " Your task was delivered to it as a steer message instead."
										: " Use steer_subagent to send it a message."),
							},
						],
						isError: !steered,
					};
				}
				resumesInFlight.add(resume.sessionId);
				// Fallback only: the spawn normally clears this at once; this covers a dispatch that fails before it.
				setTimeout(() => resumesInFlight.delete(resume.sessionId), 30_000).unref?.();
			}

			const dispatchDefaults: DispatchDefaults = {
				model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
				thinkingLevel: ctx.thinkingLevel,
				label: resume?.label ?? resolveWorkstreamLabel(labelSource, params.label),
				resume,
			};
			const discovery = discoverAgents(ctx.cwd, agentScope);
			const agents = discovery.agents;
			const confirmProjectAgents = params.confirmProjectAgents ?? true;

			const hasChain = (params.chain?.length ?? 0) > 0;
			const hasTasks = (params.tasks?.length ?? 0) > 0;
			const hasSingle = Boolean(params.agent && params.task);
			const modeCount = Number(hasChain) + Number(hasTasks) + Number(hasSingle);

			const makeDetails =
				(mode: "single" | "parallel" | "chain") =>
				(results: SingleResult[]): SubagentDetails => ({
					mode,
					agentScope,
					projectAgentsDir: discovery.projectAgentsDir,
					results,
				});

			if (modeCount !== 1) {
				const available = agents.map((a) => `${a.name} (${a.source})`).join(", ") || "none";
				return {
					content: [
						{
							type: "text",
							text: `Invalid parameters. Provide exactly one mode.\nAvailable agents: ${available}`,
						},
					],
					details: makeDetails("single")([]),
				};
			}

			if (
				(agentScope === "project" || agentScope === "both") &&
				confirmProjectAgents &&
				ctx.hasUI &&
				!ctx.isProjectTrusted()
			) {
				const requestedAgentNames = new Set<string>();
				if (params.chain) for (const step of params.chain) requestedAgentNames.add(step.agent);
				if (params.tasks) for (const t of params.tasks) requestedAgentNames.add(t.agent);
				if (params.agent) requestedAgentNames.add(params.agent);

				const projectAgentsRequested = Array.from(requestedAgentNames)
					.map((name) => agents.find((a) => a.name === name))
					.filter((a): a is AgentConfig => a?.source === "project");

				if (projectAgentsRequested.length > 0) {
					const names = projectAgentsRequested.map((a) => a.name).join(", ");
					const dir = discovery.projectAgentsDir ?? "(unknown)";
					const ok = await ctx.ui.confirm(
						"Run project-local agents?",
						`Agents: ${names}\nSource: ${dir}\n\nProject agents are repo-controlled. Only continue for trusted repositories.`,
					);
					if (!ok)
						return {
							content: [{ type: "text", text: "Canceled: project-local agents not approved." }],
							details: makeDetails(hasChain ? "chain" : hasTasks ? "parallel" : "single")([]),
						};
				}
			}

			if (params.chain && params.chain.length > 0) {
				const results: SingleResult[] = [];
				let previousOutput = "";

				for (let i = 0; i < params.chain.length; i++) {
					const step = params.chain[i];
					const taskWithContext = step.task.replace(/\{previous\}/g, previousOutput);

					// Create update callback that includes all previous results
					const chainUpdate: OnUpdateCallback | undefined = onUpdate
						? (partial) => {
								// Combine completed results with current streaming result
								const currentResult = partial.details?.results[0];
								if (currentResult) {
									const allResults = [...results, currentResult];
									onUpdate({
										content: partial.content,
										details: makeDetails("chain")(allResults),
									});
								}
							}
						: undefined;

					const result = await runSingleAgent(
						ctx.cwd,
						dispatchDefaults,
						agents,
						step.agent,
						taskWithContext,
						step.cwd,
						i + 1,
						signal,
						chainUpdate,
						makeDetails("chain"),
					);
					results.push(result);

					const isError = isFailedResult(result);
					if (isError) {
						const errorMsg = getResultOutput(result);
						return {
							content: [{ type: "text", text: `Chain stopped at step ${i + 1} (${step.agent}): ${errorMsg}` }],
							details: makeDetails("chain")(results),
							isError: true,
						};
					}
					previousOutput = getFinalOutput(result.messages);
				}
				return {
					content: [{ type: "text", text: getFinalOutput(results[results.length - 1].messages) || "(no output)" }],
					details: makeDetails("chain")(results),
				};
			}

			if (params.tasks && params.tasks.length > 0) {
				if (params.tasks.length > MAX_PARALLEL_TASKS)
					return {
						content: [
							{
								type: "text",
								text: `Too many parallel tasks (${params.tasks.length}). Max is ${MAX_PARALLEL_TASKS}.`,
							},
						],
						details: makeDetails("parallel")([]),
					};

				// Same default as single mode: any lead in the batch backgrounds it. Each task becomes
				// its own job so results land in the conversation one by one.
				const parallelBackground =
					params.background ?? params.tasks.some((t) => agents.find((a) => a.name === t.agent)?.tier === "lead");
				if (parallelBackground) {
					const lines = params.tasks.map((t) => {
						const name = startBackgroundJob(
							ctx.cwd,
							dispatchDefaults,
							agents,
							t.agent,
							t.task,
							t.cwd,
							makeDetails("single"),
						);
						return `- ${name} (${t.agent})`;
					});
					return {
						content: [
							{
								type: "text",
								text:
									`Dispatched ${lines.length} agents in the background. They are running now and each result ` +
									`will arrive as a separate message when that agent finishes. Do not wait for them, do not ` +
									`re-dispatch them, and stay responsive to the user in the meantime.\n${lines.join("\n")}`,
							},
						],
						details: makeDetails("parallel")([]),
					};
				}

				// Track all results for streaming updates
				const allResults: SingleResult[] = new Array(params.tasks.length);

				// Initialize placeholder results
				for (let i = 0; i < params.tasks.length; i++) {
					allResults[i] = {
						agent: params.tasks[i].agent,
						agentSource: "unknown",
						task: params.tasks[i].task,
						exitCode: -1, // -1 = still running
						messages: [],
						stderr: "",
						usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
					};
				}

				const emitParallelUpdate = () => {
					if (onUpdate) {
						const running = allResults.filter((r) => r.exitCode === -1).length;
						const done = allResults.filter((r) => r.exitCode !== -1).length;
						onUpdate({
							content: [
								{ type: "text", text: `Parallel: ${done}/${allResults.length} done, ${running} running...` },
							],
							details: makeDetails("parallel")([...allResults]),
						});
					}
				};

				const results = await mapWithConcurrencyLimit(params.tasks, MAX_CONCURRENCY, async (t, index) => {
					const result = await runSingleAgent(
						ctx.cwd,
						dispatchDefaults,
						agents,
						t.agent,
						t.task,
						t.cwd,
						undefined,
						signal,
						// Per-task update callback
						(partial) => {
							if (partial.details?.results[0]) {
								allResults[index] = partial.details.results[0];
								emitParallelUpdate();
							}
						},
						makeDetails("parallel"),
					);
					allResults[index] = result;
					emitParallelUpdate();
					return result;
				});

				const successCount = results.filter((r) => !isFailedResult(r)).length;
				const summaries = results.map((r) => {
					const output = truncateParallelOutput(getResultOutput(r));
					const status = isFailedResult(r)
						? `failed${r.stopReason && r.stopReason !== "end" ? ` (${r.stopReason})` : ""}`
						: "completed";
					return `### [${r.agent}] ${status}\n\n${output}`;
				});
				return {
					content: [
						{
							type: "text",
							text: `Parallel: ${successCount}/${results.length} succeeded\n\n${summaries.join("\n\n---\n\n")}`,
						},
					],
					details: makeDetails("parallel")(results),
				};
			}

			// Resuming implies the agent that owns the session, so the caller need
			// not repeat it.
			if (resume && !params.agent && params.task) {
				params = { ...params, agent: resume.agent };
			}

			if (params.agent && params.task) {
				// Leads own a whole ticket and run for minutes. Blocking the tool call
				// holds the assistant turn open, which parks everything the user types
				// behind the agent as a steering message. Backgrounding returns the turn
				// immediately so the conversation stays live.
				const targetAgent = agents.find((a) => a.name === params.agent);
				const background = params.background ?? targetAgent?.tier === "lead";

				if (background && targetAgent) {
					return dispatchInBackground(
						ctx.cwd,
						dispatchDefaults,
						agents,
						params.agent,
						params.task,
						params.cwd,
						makeDetails("single"),
					);
				}

				const result = await runSingleAgent(
					ctx.cwd,
					dispatchDefaults,
					agents,
					params.agent,
					params.task,
					params.cwd,
					undefined,
					signal,
					onUpdate,
					makeDetails("single"),
				);
				const isError = isFailedResult(result);
				if (isError) {
					const errorMsg = getResultOutput(result);
					return {
						content: [{ type: "text", text: `Agent ${result.stopReason || "failed"}: ${errorMsg}` }],
						details: makeDetails("single")([result]),
						isError: true,
					};
				}
				return {
					content: [{ type: "text", text: getFinalOutput(result.messages) || "(no output)" }],
					details: makeDetails("single")([result]),
				};
			}

			const available = agents.map((a) => `${a.name} (${a.source})`).join(", ") || "none";
			return {
				content: [{ type: "text", text: `Invalid parameters. Available agents: ${available}` }],
				details: makeDetails("single")([]),
			};
		},

		renderCall(args, theme, _context) {
			const scope: AgentScope = args.agentScope ?? "user";
			if (args.chain && args.chain.length > 0) {
				let text =
					theme.fg("toolTitle", theme.bold("subagent ")) +
					theme.fg("accent", `chain (${args.chain.length} steps)`) +
					theme.fg("muted", ` [${scope}]`);
				for (let i = 0; i < Math.min(args.chain.length, 3); i++) {
					const step = args.chain[i];
					// Clean up {previous} placeholder for display
					const cleanTask = step.task.replace(/\{previous\}/g, "").trim();
					const preview = cleanTask.length > 40 ? `${cleanTask.slice(0, 40)}...` : cleanTask;
					text +=
						"\n  " +
						theme.fg("muted", `${i + 1}.`) +
						" " +
						theme.fg("accent", step.agent) +
						theme.fg("dim", ` ${preview}`);
				}
				if (args.chain.length > 3) text += `\n  ${theme.fg("muted", `... +${args.chain.length - 3} more`)}`;
				return new Text(text, 0, 0);
			}
			if (args.tasks && args.tasks.length > 0) {
				let text =
					theme.fg("toolTitle", theme.bold("subagent ")) +
					theme.fg("accent", `parallel (${args.tasks.length} tasks)`) +
					theme.fg("muted", ` [${scope}]`);
				for (const t of args.tasks.slice(0, 3)) {
					const preview = t.task.length > 40 ? `${t.task.slice(0, 40)}...` : t.task;
					text += `\n  ${theme.fg("accent", t.agent)}${theme.fg("dim", ` ${preview}`)}`;
				}
				if (args.tasks.length > 3) text += `\n  ${theme.fg("muted", `... +${args.tasks.length - 3} more`)}`;
				return new Text(text, 0, 0);
			}
			const agentName = args.agent || "...";
			const preview = args.task ? (args.task.length > 60 ? `${args.task.slice(0, 60)}...` : args.task) : "...";
			let text =
				theme.fg("toolTitle", theme.bold("subagent ")) +
				theme.fg("accent", agentName) +
				theme.fg("muted", ` [${scope}]`);
			text += `\n  ${theme.fg("dim", preview)}`;
			return new Text(text, 0, 0);
		},

		renderResult(result, { expanded }, theme, _context) {
			const details = result.details as SubagentDetails | undefined;
			if (!details || details.results.length === 0) {
				const text = result.content[0];
				return new Text(text?.type === "text" ? text.text : "(no output)", 0, 0);
			}

			const mdTheme = getMarkdownTheme();

			const renderDisplayItems = (items: DisplayItem[], limit?: number) => {
				const toShow = limit ? items.slice(-limit) : items;
				const skipped = limit && items.length > limit ? items.length - limit : 0;
				let text = "";
				if (skipped > 0) text += theme.fg("muted", `... ${skipped} earlier items\n`);
				for (const item of toShow) {
					if (item.type === "text") {
						const preview = expanded ? item.text : item.text.split("\n").slice(0, 3).join("\n");
						text += `${theme.fg("toolOutput", preview)}\n`;
					} else {
						text += `${theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme))}\n`;
					}
				}
				return text.trimEnd();
			};

			if (details.mode === "single" && details.results.length === 1) {
				const r = details.results[0];
				const isError = isFailedResult(r);
				const icon = isError ? theme.fg("error", "✗") : theme.fg("success", "✓");
				const displayItems = getDisplayItems(r.messages);
				const finalOutput = getFinalOutput(r.messages);

				if (expanded) {
					const container = new Container();
					let header = `${icon} ${theme.fg("toolTitle", theme.bold(r.agent))}${theme.fg("muted", ` (${r.agentSource})`)}`;
					if (isError && r.stopReason) header += ` ${theme.fg("error", `[${r.stopReason}]`)}`;
					container.addChild(new Text(header, 0, 0));
					if (isError && r.errorMessage)
						container.addChild(new Text(theme.fg("error", `Error: ${r.errorMessage}`), 0, 0));
					container.addChild(new Spacer(1));
					container.addChild(new Text(theme.fg("muted", "─── Task ───"), 0, 0));
					container.addChild(new Text(theme.fg("dim", r.task), 0, 0));
					container.addChild(new Spacer(1));
					container.addChild(new Text(theme.fg("muted", "─── Output ───"), 0, 0));
					if (displayItems.length === 0 && !finalOutput) {
						container.addChild(new Text(theme.fg("muted", "(no output)"), 0, 0));
					} else {
						for (const item of displayItems) {
							if (item.type === "toolCall")
								container.addChild(
									new Text(
										theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme)),
										0,
										0,
									),
								);
						}
						if (finalOutput) {
							container.addChild(new Spacer(1));
							container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
						}
					}
					const usageStr = formatUsageStats(r.usage, r.model);
					if (usageStr) {
						container.addChild(new Spacer(1));
						container.addChild(new Text(theme.fg("dim", usageStr), 0, 0));
					}
					return container;
				}

				let text = `${icon} ${theme.fg("toolTitle", theme.bold(r.agent))}${theme.fg("muted", ` (${r.agentSource})`)}`;
				if (isError && r.stopReason) text += ` ${theme.fg("error", `[${r.stopReason}]`)}`;
				if (isError && r.errorMessage) text += `\n${theme.fg("error", `Error: ${r.errorMessage}`)}`;
				else if (displayItems.length === 0) text += `\n${theme.fg("muted", "(no output)")}`;
				else {
					text += `\n${renderDisplayItems(displayItems, COLLAPSED_ITEM_COUNT)}`;
					if (displayItems.length > COLLAPSED_ITEM_COUNT) text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
				}
				const usageStr = formatUsageStats(r.usage, r.model);
				if (usageStr) text += `\n${theme.fg("dim", usageStr)}`;
				return new Text(text, 0, 0);
			}

			const aggregateUsage = (results: SingleResult[]) => {
				const total = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 };
				for (const r of results) {
					total.input += r.usage.input;
					total.output += r.usage.output;
					total.cacheRead += r.usage.cacheRead;
					total.cacheWrite += r.usage.cacheWrite;
					total.cost += r.usage.cost;
					total.turns += r.usage.turns;
				}
				return total;
			};

			if (details.mode === "chain") {
				const successCount = details.results.filter((r) => r.exitCode === 0).length;
				const icon = successCount === details.results.length ? theme.fg("success", "✓") : theme.fg("error", "✗");

				if (expanded) {
					const container = new Container();
					container.addChild(
						new Text(
							icon +
								" " +
								theme.fg("toolTitle", theme.bold("chain ")) +
								theme.fg("accent", `${successCount}/${details.results.length} steps`),
							0,
							0,
						),
					);

					for (const r of details.results) {
						const rIcon = r.exitCode === 0 ? theme.fg("success", "✓") : theme.fg("error", "✗");
						const displayItems = getDisplayItems(r.messages);
						const finalOutput = getFinalOutput(r.messages);

						container.addChild(new Spacer(1));
						container.addChild(
							new Text(
								`${theme.fg("muted", `─── Step ${r.step}: `) + theme.fg("accent", r.agent)} ${rIcon}`,
								0,
								0,
							),
						);
						container.addChild(new Text(theme.fg("muted", "Task: ") + theme.fg("dim", r.task), 0, 0));

						// Show tool calls
						for (const item of displayItems) {
							if (item.type === "toolCall") {
								container.addChild(
									new Text(
										theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme)),
										0,
										0,
									),
								);
							}
						}

						// Show final output as markdown
						if (finalOutput) {
							container.addChild(new Spacer(1));
							container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
						}

						const stepUsage = formatUsageStats(r.usage, r.model);
						if (stepUsage) container.addChild(new Text(theme.fg("dim", stepUsage), 0, 0));
					}

					const usageStr = formatUsageStats(aggregateUsage(details.results));
					if (usageStr) {
						container.addChild(new Spacer(1));
						container.addChild(new Text(theme.fg("dim", `Total: ${usageStr}`), 0, 0));
					}
					return container;
				}

				// Collapsed view
				let text =
					icon +
					" " +
					theme.fg("toolTitle", theme.bold("chain ")) +
					theme.fg("accent", `${successCount}/${details.results.length} steps`);
				for (const r of details.results) {
					const rIcon = r.exitCode === 0 ? theme.fg("success", "✓") : theme.fg("error", "✗");
					const displayItems = getDisplayItems(r.messages);
					text += `\n\n${theme.fg("muted", `─── Step ${r.step}: `)}${theme.fg("accent", r.agent)} ${rIcon}`;
					if (displayItems.length === 0) text += `\n${theme.fg("muted", "(no output)")}`;
					else text += `\n${renderDisplayItems(displayItems, 5)}`;
				}
				const usageStr = formatUsageStats(aggregateUsage(details.results));
				if (usageStr) text += `\n\n${theme.fg("dim", `Total: ${usageStr}`)}`;
				text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
				return new Text(text, 0, 0);
			}

			if (details.mode === "parallel") {
				const running = details.results.filter((r) => r.exitCode === -1).length;
				const successCount = details.results.filter((r) => r.exitCode !== -1 && !isFailedResult(r)).length;
				const failCount = details.results.filter((r) => r.exitCode !== -1 && isFailedResult(r)).length;
				const isRunning = running > 0;
				const icon = isRunning
					? theme.fg("warning", "⏳")
					: failCount > 0
						? theme.fg("warning", "◐")
						: theme.fg("success", "✓");
				const status = isRunning
					? `${successCount + failCount}/${details.results.length} done, ${running} running`
					: `${successCount}/${details.results.length} tasks`;

				if (expanded && !isRunning) {
					const container = new Container();
					container.addChild(
						new Text(
							`${icon} ${theme.fg("toolTitle", theme.bold("parallel "))}${theme.fg("accent", status)}`,
							0,
							0,
						),
					);

					for (const r of details.results) {
						const rIcon = isFailedResult(r) ? theme.fg("error", "✗") : theme.fg("success", "✓");
						const displayItems = getDisplayItems(r.messages);
						const finalOutput = getFinalOutput(r.messages);

						container.addChild(new Spacer(1));
						container.addChild(
							new Text(`${theme.fg("muted", "─── ") + theme.fg("accent", r.agent)} ${rIcon}`, 0, 0),
						);
						container.addChild(new Text(theme.fg("muted", "Task: ") + theme.fg("dim", r.task), 0, 0));

						// Show tool calls
						for (const item of displayItems) {
							if (item.type === "toolCall") {
								container.addChild(
									new Text(
										theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme)),
										0,
										0,
									),
								);
							}
						}

						// Show final output as markdown
						if (finalOutput) {
							container.addChild(new Spacer(1));
							container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
						}

						const taskUsage = formatUsageStats(r.usage, r.model);
						if (taskUsage) container.addChild(new Text(theme.fg("dim", taskUsage), 0, 0));
					}

					const usageStr = formatUsageStats(aggregateUsage(details.results));
					if (usageStr) {
						container.addChild(new Spacer(1));
						container.addChild(new Text(theme.fg("dim", `Total: ${usageStr}`), 0, 0));
					}
					return container;
				}

				// Collapsed view (or still running)
				let text = `${icon} ${theme.fg("toolTitle", theme.bold("parallel "))}${theme.fg("accent", status)}`;
				for (const r of details.results) {
					const rIcon =
						r.exitCode === -1
							? theme.fg("warning", "⏳")
							: isFailedResult(r)
								? theme.fg("error", "✗")
								: theme.fg("success", "✓");
					const displayItems = getDisplayItems(r.messages);
					text += `\n\n${theme.fg("muted", "─── ")}${theme.fg("accent", r.agent)} ${rIcon}`;
					if (displayItems.length === 0)
						text += `\n${theme.fg("muted", r.exitCode === -1 ? "(running...)" : "(no output)")}`;
					else text += `\n${renderDisplayItems(displayItems, 5)}`;
				}
				if (!isRunning) {
					const usageStr = formatUsageStats(aggregateUsage(details.results));
					if (usageStr) text += `\n\n${theme.fg("dim", `Total: ${usageStr}`)}`;
				}
				if (!expanded) text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
				return new Text(text, 0, 0);
			}

			const text = result.content[0];
			return new Text(text?.type === "text" ? text.text : "(no output)", 0, 0);
		},
	});

	registerAgentChatCommand(pi);

	// Only the interactive session draws the tree; children run headless.
	let stopMailbox: (() => void) | undefined;
	let stopDownInbox: (() => void) | undefined;

	pi.on("session_start", async (_event, ctx) => {
		// Root session only (depth 0), headless -p included: recovery must run on a headless restart too, not just
		// an interactive one - that is exactly how a crashed root process comes back.
		if (depth === 0) recoverInterruptedProcessRuns(pi);

		if (!ctx.hasUI) {
			// Headless child (depth > 0). SELF_RUN_ID is the same id this process was
			// launched with (--session-id/--session), so it doubles as "my own inbox".
			// The root has no RUN_ID_ENV_VAR and so no inbox of its own: it is steered
			// through its normal input, same as the user.
			if (SELF_RUN_ID && !stopDownInbox) {
				stopDownInbox = watchDownInbox(SELF_RUN_ID, (note) => {
					try {
						pi.sendMessage(
							{
								customType: "subagent-steer",
								content: `Steering message from the chief of staff:\n\n${note.message}`,
								display: true,
							},
							{ deliverAs: "steer" },
						);
					} catch {
						// Session torn down; the message was already consumed. Acceptable loss.
					}
				});
			}
			return;
		}
		treeMonitor.attach(ctx.ui as never);
		pruneRuns();
		// Only the root session reads the mailbox. Notes from leads arrive as
		// follow-ups that trigger a turn, so the chief of staff can relay them
		// (the telegram extension mirrors that reply to the phone).
		if (depth === 0 && !stopMailbox) {
			stopMailbox = watchMailbox((note) => {
				if (note.kind === "final" || note.kind === "watchdog") {
					// Single delivery path for background results and watchdog alerts: both are
					// already formatted as the message the chief of staff should see, relayed verbatim.
					try {
						pi.sendMessage(
							{
								customType: note.kind === "watchdog" ? "subagent-watchdog-alert" : "subagent-background-result",
								content: note.message,
								display: true,
								details: { sessionName: note.sessionName, sessionId: note.runId !== "unknown" ? note.runId : undefined, label: note.label || undefined },
							},
							{ deliverAs: "followUp", triggerTurn: true },
						);
					} catch {
						// Session torn down; the note was already consumed. Acceptable loss.
					}
					return;
				}

				recordCanvasEvent(note.label, "report_up", note.message);
				const who = note.label ? `${note.label} (${note.sessionName})` : note.sessionName;
				try {
					pi.sendMessage(
						{
							customType: "subagent-report-up",
							content: `Progress note from lead ${who}, still running:\n\n${note.message}`,
							display: true,
							details: { sessionName: note.sessionName, sessionId: note.runId !== "unknown" ? note.runId : undefined, label: note.label || undefined },
						},
						{ deliverAs: "followUp", triggerTurn: true },
					);
				} catch {
					// Session torn down; the note was already consumed. Acceptable loss.
				}
			});
		}
	});

	pi.on("session_shutdown", async (event, ctx) => {
		// This event fires for reload/new/resume/fork as well as quit. Only a real
		// quit should reap background agents: killing them on /reload destroys
		// minutes of work for what the user experiences as a config refresh.
		// Everything else leaves them running; their sessions are on disk and
		// stay reachable through /agent.
		const reason = (event as { reason?: string } | undefined)?.reason;
		if (reason === "quit") {
			for (const job of backgroundJobs.values()) job.controller.abort();
			backgroundJobs.clear();
		} else if (backgroundJobs.size > 0 && ctx?.hasUI) {
			const names = [...backgroundJobs.values()].map((j) => j.run.sessionName).join(", ");
			ctx.ui.notify(`${backgroundJobs.size} background agent(s) still running: ${names}. Reopen with /agent.`, "info");
		}
		treeMonitor.detach();
		stopMailbox?.();
		stopMailbox = undefined;
		stopDownInbox?.();
		stopDownInbox = undefined;
	});

	pi.registerCommand("agent-cancel", {
		description: "Stop a background agent",
		handler: async (_args, ctx) => {
			const jobs = [...backgroundJobs.values()];
			if (jobs.length === 0) {
				ctx.ui.notify("No background agents are running.", "info");
				return;
			}

			const labels = jobs.map((j) => `${j.run.sessionName} \u2014 ${j.run.task.replace(/\s+/g, " ").slice(0, 60)}`);
			const choice = await ctx.ui.select("Stop which background agent?", labels);
			if (!choice) return;

			const job = jobs[labels.indexOf(choice)];
			if (!job) return;
			job.controller.abort();
			ctx.ui.notify(`Stopping ${job.run.sessionName}.`, "info");
		},
	});

	pi.registerShortcut("ctrl+alt+a", {
		description: "Open a subagent session",
		handler: async (ctx) => {
			await pickAndOpenRun(ctx as never, "");
		},
	});
}

/**
 * Start a run without waiting for it, and return a receipt the model can relay.
 *
 * The promise is deliberately not awaited. It stays alive in the closure, the
 * child keeps streaming into its own session, and `finalizeBackgroundJob`
 * puts the outcome back into the conversation once it lands.
 */
function startBackgroundJob(
	defaultCwd: string,
	dispatchDefaults: DispatchDefaults,
	agents: AgentConfig[],
	agentName: string,
	task: string,
	cwd: string | undefined,
	makeDetails: (results: SingleResult[]) => SubagentDetails,
): string {
	const controller = new AbortController();
	const handle: RunHandle = {};

	const pending = runSingleAgent(
		defaultCwd,
		dispatchDefaults,
		agents,
		agentName,
		task,
		cwd,
		undefined,
		controller.signal,
		undefined,
		makeDetails,
		handle,
	);

	if (handle.run) backgroundJobs.set(handle.run.sessionId, { controller, run: handle.run });

	pending
		.then((result) => finalizeBackgroundJob(agentName, handle, controller, result, null))
		.catch((error) => finalizeBackgroundJob(agentName, handle, controller, null, error))
		.finally(() => {
			// Only clear the slot if it is still ours: a resumed dispatch for the same
			// sessionId has already overwritten it with its own controller, and this
			// stale job must not delete the live one's bookkeeping out from under it.
			if (handle.run && backgroundJobs.get(handle.run.sessionId)?.controller === controller) {
				backgroundJobs.delete(handle.run.sessionId);
			}
		});

	return handle.run?.sessionName ?? agentName;
}

function dispatchInBackground(
	defaultCwd: string,
	dispatchDefaults: DispatchDefaults,
	agents: AgentConfig[],
	agentName: string,
	task: string,
	cwd: string | undefined,
	makeDetails: (results: SingleResult[]) => SubagentDetails,
): AgentToolResult<SubagentDetails> {
	const name = startBackgroundJob(defaultCwd, dispatchDefaults, agents, agentName, task, cwd, makeDetails);
	return {
		content: [
			{
				type: "text",
				text:
					`Dispatched ${name} in the background. It is running now and its result will arrive ` +
					`as a separate message when it finishes. Do not wait for it, do not re-dispatch it, ` +
					`and stay responsive to the user in the meantime.`,
			},
		],
		// No results yet by definition; the tree widget carries live status instead.
		details: makeDetails([]),
	};
}

/**
 * Format a finished background run's outcome into the single line (plus
 * optional report body) that is relayed back into the conversation.
 *
 * Pulled out of `finalizeBackgroundJob` so a test can check its text without
 * touching the mailbox or the module-level job registry.
 */
function formatBackgroundResultText(
	name: string,
	result: SingleResult | null,
	error: unknown,
	stoppedReason?: string,
): string {
	if (stoppedReason) return `Background agent ${name} stopped: ${stoppedReason}`;
	if (error) {
		const message = error instanceof Error ? error.message : String(error);
		return `Background agent ${name} stopped: ${message}`;
	}
	if (result && isFailedResult(result)) {
		return `Background agent ${name} failed: ${getResultOutput(result).slice(0, BACKGROUND_RESULT_CAP)}`;
	}
	if (result) {
		return `Background agent ${name} finished. Its report follows.\n\n${getResultOutput(result).slice(0, BACKGROUND_RESULT_CAP)}`;
	}
	return `Background agent ${name} ended without a result.`;
}

/**
 * Push a finished background run back into the session once it lands.
 *
 * A depth-0 (root/interactive) session routes through the mailbox rather than
 * a direct `pi.sendMessage`: the `pending` promise this hangs off belongs to
 * whichever evaluation started the job, and a `/reload` tears that
 * evaluation's session down, so a direct send would go nowhere there. The
 * mailbox file survives a reload and is re-watched by the new evaluation's
 * root session, which is what actually delivers the note as a followUp with
 * `triggerTurn` (see the `watchMailbox` wiring in the default export).
 *
 * A depth>0 session (a lead running its own background workers) is never
 * reloaded out from under itself the same way, and it is not the process that
 * watches the mailbox — only the root session does — so it delivers directly
 * through its own `extensionApi.sendMessage` instead.
 */
function finalizeBackgroundJob(
	agentName: string,
	handle: RunHandle,
	controller: AbortController,
	result: SingleResult | null,
	error: unknown,
): void {
	const run = handle.run;

	if (run) {
		const current = backgroundJobs.get(run.sessionId);
		if (current && current.controller !== controller) {
			// A resume for this same sessionId has already registered its own job.
			// This promise belongs to a run that was superseded (e.g. the chief of
			// staff killed the underlying process and resumed the session); it is
			// only resolving now because the kill made it exit. Posting here would
			// misreport a live run as finished/failed, so it is dropped.
			return;
		}
		// A resume outside this process's backgroundJobs tracking (e.g. the chief of
		// staff resuming the session directly, not through another dispatch) rewrites
		// the persisted record's identity - pid for a spawned process, hostPid for a
		// durable conversation - before it starts. If the record has since moved on
		// from the identity this promise belongs to, a newer attempt already settled
		// (or is still running) and this stale result must not land on top of it.
		const latest = findRun(run.sessionId);
		if (latest) {
			const identityMoved =
				(run.pid !== undefined && latest.pid !== run.pid) ||
				(run.hostPid !== undefined && latest.hostPid !== run.hostPid);
			if (identityMoved) return;
		}
	}

	const name = run?.sessionName ?? agentName;
	// A record someone marked failed with an error reason was stopped on purpose, not a crash.
	const latestRecord = run ? findRun(run.sessionId) : null;
	const stoppedReason =
		!error && latestRecord?.status === "failed" && latestRecord.error?.trim() ? latestRecord.error.trim() : undefined;
	const text = formatBackgroundResultText(name, result, error, stoppedReason);

	if (getCurrentDepth() > 0) {
		try {
			extensionApi?.sendMessage(
				{ customType: "subagent-background-result", content: text, display: true },
				{ deliverAs: "followUp", triggerTurn: true },
			);
		} catch {
			// A session torn down before the agent landed has nowhere to receive this.
			// The run is still on disk and reachable through /agent.
		}
		return;
	}

	const status: "finished" | "failed" | "stopped" = error || stoppedReason
		? "stopped"
		: result && isFailedResult(result)
			? "failed"
			: result
				? "finished"
				: "failed";

	postNote({
		runId: run?.sessionId ?? "unknown",
		sessionName: name,
		label: run?.label ?? "",
		message: text,
		createdAt: new Date().toISOString(),
		kind: "final",
		status,
	});
}

type PickerContext = {
	ui: {
		select: (title: string, options: string[]) => Promise<string | undefined>;
		notify: (message: string, level: "info" | "warning" | "error") => void;
	};
};

/**
 * Show the run picker and open the chosen session.
 *
 * Ordering puts running leads first: those are the long-lived project agents
 * worth stepping into, whereas a worker's context is usually disposable.
 */
async function pickAndOpenRun(ctx: PickerContext, filter: string): Promise<void> {
	const runs = reattachableRuns(60).filter(
		(r) =>
			!filter ||
			r.sessionName.toLowerCase().includes(filter) ||
			r.agent.toLowerCase().includes(filter) ||
			r.label.toLowerCase().includes(filter),
	);

	if (runs.length === 0) {
		ctx.ui.notify(filter ? `No subagent runs match "${filter}".` : "No subagent runs recorded yet.", "info");
		return;
	}

	const labels = runs.map(describeRun);
	const choice = await ctx.ui.select("Talk to which agent?", labels);
	if (!choice) return;

	const run = runs[labels.indexOf(choice)];
	if (run) openRunInTerminal(run, ctx);
}

function registerAgentChatCommand(pi: ExtensionAPI) {
	pi.registerCommand("agent", {
		description: "Open a subagent session in a new terminal tab and talk to it directly",
		handler: async (args, ctx) => {
			await pickAndOpenRun(ctx as never, args.trim().toLowerCase());
		},
	});
}


function openRunInTerminal(run: SubagentRun, ctx: { ui: { notify: (m: string, l: "info" | "warning" | "error") => void } }) {
	// The workhub web host registers this to open the run in its own transcript viewer instead of a terminal tab.
	const openInHost = (globalThis as any)[Symbol.for("workhub.open-run")];
	if (typeof openInHost === "function") {
		openInHost(run.sessionId);
		ctx.ui.notify(`Opened ${run.sessionName} in the agents panel.`, "info");
		return;
	}
	if (run.runner === "durable") {
		// Not a `pi` session on disk to reattach to: durable_subagent with resume is how you continue it.
		ctx.ui.notify(
			`"${run.sessionName}" is a durable run, not a spawned session. Continue it with durable_subagent, resume: "${run.sessionName}".`,
			"info",
		);
		return;
	}
	const invocation = getPiInvocation(buildReattachArgs(run));
	const manualCommand = [invocation.command, ...invocation.args].map((p) => (p.includes(" ") ? `"${p}"` : p)).join(" ");

	// -w 0 targets the current Windows Terminal window, so the agent arrives as a
	// sibling tab instead of a detached window.
	const wtArgs = [
		"-w",
		"0",
		"new-tab",
		"--title",
		run.sessionName,
		"-d",
		run.cwd,
		invocation.command,
		...invocation.args,
	];

	try {
		const child = spawn("wt.exe", wtArgs, { detached: true, stdio: "ignore", shell: false });
		child.on("error", () => {
			ctx.ui.notify(`Could not launch Windows Terminal. Run manually:\n${manualCommand}`, "warning");
		});
		child.unref();
		ctx.ui.notify(`Opened ${run.sessionName} in a new tab.`, "info");
	} catch {
		ctx.ui.notify(`Could not launch Windows Terminal. Run manually:\n${manualCommand}`, "warning");
	}
}

/**
 * Not part of the extension's public API — a seam for the out-of-process
 * harnesses under tmp/ to drive the background-result delivery path and the
 * superseded-run check without spawning real pi child processes.
 */
export const __testing = { finalizeBackgroundJob, formatBackgroundResultText, backgroundJobs };
