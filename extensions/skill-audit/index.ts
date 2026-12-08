/**
 * Skill audit, after Hermes Agent's background review: a fork of the chief of staff's own
 * conversation (same model, same system prompt and tool declarations, the live messages plus a
 * review prompt) proposes edits to AGENTS.md, skills and agent definitions through skill_propose.
 * Nothing is written until the user ticks items on the approval page and skill_audit_apply runs.
 *
 * The fork is never persisted: it calls the model directly with its own session id, so the real
 * session file, the transcript and the main conversation's provider state are untouched. It may
 * only call read/grep/find/ls and skill_propose; other calls get a denial. A new live turn
 * cancels it; it runs again when that turn ends. Each start, result, skip, failure and cancel
 * posts one status line in chat and on the Workhub feed (no turn).
 *
 * Root session only (depth 0). Runs after the turn in which a Workhub card closed (at most once
 * a day), on skill_audit, /audit or a chat message that is just "audit", and, when
 * skillAudit.nudgeInterval is set in settings.json, every that many tool-calling turns.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import {
	convertToLlm,
	createFindTool,
	createGrepTool,
	createLsTool,
	createReadTool,
	getAgentDir,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	AUDIT_ID_RE,
	MAX_PROPOSALS,
	STALE_DAYS,
	applyAudit,
	auditDir,
	checkProposal,
	checkTarget,
	curate,
	findAnchor,
	isLocked,
	listTargets,
	lockName,
	markRejected,
	newAuditId,
	normPath,
	pageId,
	readAuditFile,
	readState,
	recentRejections,
	recordRejections,
	renderPage,
	scanUsage,
	tickedFromAnswer,
	undo,
	writeAuditFile,
	writeState,
	type AuditFile,
	type Proposal,
	type Roots,
} from "./core.ts";
import { PROPOSE_TOOL, READ_TOOLS, buildReviewPrompt, inputBudget, runReview, toolRestriction, type ToolExecutor } from "./review.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

function getCurrentDepth(): number {
	const parsed = Number.parseInt(process.env.PI_SUBAGENT_DEPTH ?? "0", 10);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function ok(text: string) {
	return { content: [{ type: "text" as const, text }], details: {} };
}

function err(text: string) {
	return { content: [{ type: "text" as const, text }], details: {}, isError: true };
}

type CanvasRegistry = {
	upsertPage?: (p: { id: string; title: string; html: string; headline: string }) => { ok: true; todoId?: string } | { ok: false; error: string };
	pageAnswer?: (id: string) => { answeredAt: string | null; answer: string | null } | null;
};

type AnyMessage = { role?: string; content?: unknown; timestamp?: number };

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((c) => c && c.type === "text" && typeof c.text === "string")
		.map((c) => c.text)
		.join("\n");
}

export default function (pi: ExtensionAPI) {
	if (getCurrentDepth() > 0) return;

	const agentDir = getAgentDir();
	const roots: Roots = {
		agentDir,
		claudeDir: process.env.WORKHUB_SKILL_AUDIT_CLAUDE_DIR || path.join(os.homedir(), ".claude"),
	};

	function config(): { nudgeInterval: number; maxInputTokens?: number } {
		try {
			const s = JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf8"))?.skillAudit ?? {};
			return {
				nudgeInterval: Number.isInteger(s.nudgeInterval) && s.nudgeInterval > 0 ? s.nudgeInterval : 0,
				maxInputTokens: typeof s.maxInputTokens === "number" ? s.maxInputTokens : undefined,
			};
		} catch {
			return { nudgeInterval: 0 };
		}
	}

	let lastCtx: ExtensionContext | null = null;
	// The messages of the main session's latest model request, after every context handler: the
	// closest thing to the bytes the provider saw, reused as the fork's prefix.
	let lastRequest: AnyMessage[] | null = null;
	let pending: string | null = null;
	let running: { auditId: string; reason: string; controller: AbortController } | null = null;
	let itersSinceReview = 0;
	// Set while a fork runs: skill_propose calls from the fork land here.
	let review: { proposals: Proposal[]; readSet: Set<string>; locked: string[] } | null = null;

	function note(text: string): void {
		try {
			pi.sendMessage({ customType: "skill-audit", content: text, display: true }, { deliverAs: "followUp", triggerTurn: false });
		} catch {
			// the session is gone; the proposals file and page are still there
		}
	}

	/** A status line in chat and on the Workhub feed; never starts a turn. */
	function status(chat: string, feed = chat): void {
		note(chat);
		try {
			((globalThis as any)[Symbol.for("canvas.post-feed")] as ((text: string) => void) | undefined)?.(feed);
		} catch {
			// the feed is a convenience
		}
	}

	function shortReason(error: string | undefined): string {
		const first = (error ?? "unknown error").replace(/\s+/g, " ").trim().split(/(?<=\.)\s/)[0];
		return first.length > 140 ? `${first.slice(0, 139)}\u2026` : first;
	}

	function present(audit: AuditFile): string {
		const canvas = (globalThis as any)[Symbol.for("pi.canvas")] as CanvasRegistry | undefined;
		if (!canvas?.upsertPage) return "Workhub is not loaded; no page made";
		// New html would clear the user's submitted answer.
		if (canvas.pageAnswer?.(pageId(audit.auditId))?.answeredAt) return `page ${pageId(audit.auditId)} is already answered; apply it with skill_audit_apply`;
		const page = renderPage(roots, audit);
		const res = canvas.upsertPage(page);
		return res.ok ? `page ${page.id}${res.todoId ? ` (to-do ${res.todoId})` : ""}` : `page failed: ${res.error}`;
	}

	/** `retry` is the live turn that pre-empts the review; the review runs again once it settles. */
	function cancel(why: string, retry?: string): void {
		if (!running || running.controller.signal.aborted) return;
		console.log(`skill-audit: review ${running.auditId} cancelled (${why})${retry ? "; it runs again when the turn ends" : ""}`);
		running.controller.abort();
		if (!retry) return;
		pending = pending ?? running.reason;
		status(`Skill audit cancelled (${retry}), will retry.`);
	}

	function trigger(reason: string): void {
		pending = reason;
		if (lastCtx) maybeRun(lastCtx);
	}

	function maybeRun(ctx: ExtensionContext): void {
		if (!pending || running) return;
		try {
			if (!ctx.isIdle() || ctx.hasPendingMessages()) return;
		} catch {
			return; // stale ctx after a reload or session switch
		}
		const reason = pending;
		pending = null;
		void runAudit(ctx, reason).catch((e) => {
			console.error("skill-audit: review failed:", e);
			status(`Skill audit failed: ${shortReason((e as Error)?.message)}`);
		});
	}

	/**
	 * The claude-bridge provider refuses a system prompt it has not captured from a live turn, and
	 * its captures start empty when the host starts. The fork replays the session's prompt, so
	 * until one turn has run since the restart there is nothing for it to match.
	 */
	function bridgeHasNoCapture(model: { provider?: string; api?: string }): boolean {
		if (model.provider !== "claude-bridge" && model.api !== "claude-bridge") return false;
		const captures = (globalThis as any)[Symbol.for("claude-bridge:promptCaptures")] as { size?: number } | undefined;
		return !captures || captures.size === 0;
	}

	/**
	 * The fork's starting messages. The main session's last request (system prompt and tool
	 * declarations as sent, after context handlers) plus whatever the session gained since; if
	 * that request no longer lines up with the session, the session's own projection.
	 */
	function forkBase(ctx: ExtensionContext): { messages: AnyMessage[]; parity: string } {
		const projection = ctx.sessionManager.buildSessionProjection().messages as AnyMessage[];
		const req = lastRequest;
		if (req && req.length > 0) {
			const tail = [...req].reverse().find((m) => m.role !== "system");
			const at = tail ? projection.findIndex((m) => m.role === tail.role && m.timestamp === tail.timestamp) : -1;
			if (at >= 0) {
				const same = JSON.stringify(convertToLlm(req as any)) === JSON.stringify(convertToLlm(projection.slice(0, at + 1) as any));
				return { messages: [...req, ...projection.slice(at + 1)], parity: same ? "last request = session (identical)" : "last request as sent, plus newer session messages" };
			}
		}
		return { messages: projection, parity: "rebuilt from the session (no matching request captured)" };
	}

	/** Where the last audit stopped: its anchor if that message is still in context, else its time. */
	function coveredUpTo(messages: AnyMessage[], anchor: string | undefined, at: string | undefined): { anchor: string; at: string; opening: string } | null {
		if (!anchor && !at) return null;
		const hit = anchor ? messages.find((m) => `${m.role}:${m.timestamp}` === anchor) : undefined;
		const ms = hit?.timestamp ?? (anchor ? Number(anchor.split(":")[1]) : Date.parse(at ?? ""));
		return {
			anchor: anchor ?? "(none recorded)",
			at: Number.isFinite(ms) ? new Date(ms).toISOString() : (at ?? ""),
			opening: hit ? textOf(hit.content).replace(/\s+/g, " ").trim().slice(0, 100) : "",
		};
	}

	function readExecutor(make: (cwd: string) => { execute: (...a: any[]) => Promise<any> }, cwd: string, track: boolean): ToolExecutor {
		const tool = make(cwd);
		return async (args, id, signal) => {
			const res = await tool.execute(id, args, signal);
			const text = (res?.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n");
			if (track && review && typeof args.path === "string" && !res?.isError) {
				const p = args.path.replace(/^@/, "").replace(/^~(?=$|[\\/])/, os.homedir());
				review.readSet.add(normPath(path.resolve(cwd, p)));
			}
			return { text: text || "(empty)", isError: !!res?.isError };
		};
	}

	async function runAudit(ctx: ExtensionContext, reason: string): Promise<void> {
		const model = ctx.model;
		if (!model) return;
		if (bridgeHasNoCapture(model)) {
			console.log("skill-audit: skipped; the bridge has no captured prompt yet (no turn since the host started)");
			status("Skill audit skipped: no turn since restart yet. Send a message, then /audit.");
			return;
		}
		const now = new Date();
		const auditId = newAuditId(now);
		const controller = new AbortController();
		running = { auditId, reason, controller };
		itersSinceReview = 0;
		const state = readState(roots);
		const locked = state.locked ?? [];
		review = { proposals: [], readSet: new Set(), locked };
		try {
			const { messages: base, parity } = forkBase(ctx);
			// The fork sees the whole conversation (a sliced prefix would miss the prompt cache); the
			// prompt names where the last audit stopped.
			const covered = coveredUpTo(base, state.lastAuditAnchor, state.lastAuditAt);
			const lastMessage = [...base].reverse().find((m) => (m.role === "user" || m.role === "custom" || m.role === "assistant") && typeof m.timestamp === "number");
			const targets = listTargets(roots);
			const active = new Set(pi.getActiveTools());
			const cwd = ctx.cwd;
			const tools: Record<string, ToolExecutor> = {};
			if (active.has("read")) tools.read = readExecutor(createReadTool, cwd, true);
			if (active.has("grep")) tools.grep = readExecutor(createGrepTool, cwd, false);
			if (active.has("find")) tools.find = readExecutor(createFindTool, cwd, false);
			if (active.has("ls")) tools.ls = readExecutor(createLsTool, cwd, false);
			tools[PROPOSE_TOOL] = async (args) => {
				if (!review) return { text: "the review has ended", isError: true };
				const res = checkProposal(roots, args, { existing: review.proposals, readSet: review.readSet, locked: review.locked });
				if ("error" in res) return { text: `refused: ${res.error}`, isError: true };
				review.proposals.push(res.proposal);
				return { text: `recorded ${res.proposal.id}${res.proposal.sensitive.length ? ` (flagged sensitive: ${res.proposal.sensitive.join(", ")})` : ""}` };
			};
			const prompt =
				buildReviewPrompt({
					agentsMd: path.join(agentDir, "AGENTS.md"),
					skillsRoot: path.join(roots.claudeDir, "skills"),
					agentDirs: [path.join(agentDir, "agents"), path.join(roots.claudeDir, "agents")],
					coveredUpTo: covered,
					rejections: recentRejections(state, now).slice(0, 40),
					locked,
					maxProposals: MAX_PROPOSALS,
					existing: [...targets.skills, ...targets.agents],
				}) + toolRestriction(Object.keys(tools).filter((t) => t === PROPOSE_TOOL || (READ_TOOLS as readonly string[]).includes(t)));
			// Its own session id: the bridge keeps per-session state, which the fork must not touch.
			const forkSessionId = randomUUID();
			status("\u{1F50D} Skill audit running\u2026");
			const result = await runReview({
				base: convertToLlm(base as any),
				prompt,
				complete: (messages: Message[], signal) =>
					ctx.modelRegistry.streamSimple(model, { messages }, { sessionId: forkSessionId, reasoning: pi.getThinkingLevel(), signal } as any).result() as Promise<AssistantMessage>,
				tools,
				signal: controller.signal,
				inputBudget: inputBudget(model.contextWindow, config().maxInputTokens),
			});
			const first = result.firstRequest;
			const cache = first ? `first request: ${first.cacheRead} cached + ${first.cacheWrite} written + ${first.input} new input tokens` : "no request";
			console.log(`skill-audit: review ${auditId} ${result.status} after ${result.iterations} requests; ${parity}; ${cache}${result.denied.length ? `; denied ${result.denied.join(", ")}` : ""}${result.error ? `; ${result.error}` : ""}`);
			if (result.status === "cancelled") return;
			if (result.status === "error") {
				status(`Skill audit failed: ${shortReason(result.error)}`);
				return;
			}

			const projection = ctx.sessionManager.buildSessionProjection().messages as AnyMessage[];
			const proposals = review.proposals;
			for (const p of proposals) for (const e of p.evidence) if (!e.anchor && e.quote) e.anchor = findAnchor(projection, e.quote) ?? undefined;
			markRejected(proposals, state, now);
			const usage = await updateUsage(ctx, now.toISOString());
			const curated = curate(roots, usage, locked, now);
			const audit: AuditFile = {
				auditId,
				createdAt: new Date().toISOString(),
				since: state.lastAuditAt ?? "",
				until: now.toISOString(),
				review: { reason, model: `${model.provider}/${model.id}`, status: result.status, requests: result.iterations, parity, firstRequest: first, usage: result.usage, denied: result.denied, reply: result.finalText.slice(0, 2000) },
				proposals,
				archive: curated.archive,
				stale: curated.stale,
				rejected: [],
			};
			writeAuditFile(roots, audit);
			const fresh = readState(roots);
			fresh.usage = usage;
			// Only a finished review covers its window; one stopped by the budget or the iteration cap
			// leaves the marker where it was so the next audit reviews the same turns again.
			const finished = result.status === "done";
			if (finished) {
				fresh.lastAuditAt = audit.until;
				if (lastMessage) fresh.lastAuditAnchor = `${lastMessage.role}:${lastMessage.timestamp}`;
			}
			fresh.lastAuditId = auditId;
			writeState(roots, fresh);
			if (proposals.length === 0 && curated.archive.length === 0) {
				status(finished ? "Skill audit: nothing to propose." : `Skill audit stopped early (${result.status === "budget" ? "token budget" : "step limit"}) before proposing anything; the window stays open for the next audit.`);
				return;
			}
			const where = present(audit);
			const counts = `${proposals.length} proposal${proposals.length === 1 ? "" : "s"}${curated.archive.length ? `, ${curated.archive.length} to archive` : ""}`;
			const made = where.startsWith("page ") && !where.includes("failed");
			const headline = made ? `Skill audit: ${counts}, page ready` : `Skill audit: ${counts}; ${where}`;
			status(
				`${made ? `${headline}: [open the page](/?page=${pageId(auditId)})` : headline}. ` +
					`(When the user submits it, call skill_audit_apply with auditId ${auditId} and the ids they ticked.)`,
				made ? `${headline} (${pageId(auditId)})` : headline,
			);
		} finally {
			review = null;
			if (running?.auditId === auditId) running = null;
		}
	}

	/** The curator's use scan, picking up where the last one stopped (the first looks back STALE_DAYS x 3). */
	async function updateUsage(ctx: ExtensionContext, until: string) {
		const state = readState(roots);
		const usage = state.usage ?? { lastUsed: {} };
		const from = usage.scannedTo ?? new Date(Date.parse(until) - 3 * STALE_DAYS * DAY_MS).toISOString();
		const targets = listTargets(roots);
		const list = (d: string, ext: string) => {
			try {
				return fs.readdirSync(d).filter((f) => f.endsWith(ext)).map((f) => path.join(d, f));
			} catch {
				return [];
			}
		};
		try {
			const scan = await scanUsage({
				files: [...list(ctx.sessionManager.getSessionDir(), ".jsonl"), ...list(path.join(agentDir, "subagent-sessions"), ".jsonl"), ...list(path.join(agentDir, "subagent-runs"), ".json")],
				from,
				to: until,
				skills: targets.skills.map((s) => path.basename(path.dirname(s))),
				agents: targets.agents.map((a) => path.basename(a, ".md")),
				lastUsed: usage.lastUsed,
			});
			usage.lastUsed = scan.lastUsed;
			if (scan.earliest && (!usage.coverageFrom || scan.earliest < usage.coverageFrom)) usage.coverageFrom = scan.earliest;
			usage.scannedTo = until;
		} catch {
			// keep the old numbers; the next audit rescans
		}
		return usage;
	}

	pi.on("session_start", async (_event, ctx) => {
		lastCtx = ctx;
		lastRequest = null;
		cancel("session changed");
	});

	// A /reload replaces this instance; its review must not keep running beside the new one's.
	pi.on("session_shutdown", async () => cancel("shutting down"));

	pi.on("context_with_system", async (event) => {
		lastRequest = event.messages.slice() as AnyMessage[];
	});

	// A live turn has priority: the review gives way and runs again at the next trigger.
	pi.on("agent_start", async () => cancel("a new live turn started", "a new turn started"));

	pi.on("turn_end", async (event) => {
		const msg = event.message as { role?: string; content?: unknown };
		if (msg?.role !== "assistant" || !Array.isArray(msg.content) || !msg.content.some((c: any) => c?.type === "toolCall")) return;
		const interval = config().nudgeInterval;
		if (interval > 0 && ++itersSinceReview >= interval) {
			itersSinceReview = 0;
			pending = pending ?? `${interval} tool-calling turns since the last review`;
		}
	});

	pi.on("agent_settled", async (_event, ctx) => {
		lastCtx = ctx;
		if (pending) setTimeout(() => maybeRun(ctx), 1000).unref?.();
	});

	// Card closes come from the canvas extension. At most one automatic audit a day.
	pi.events.on("workhub:card_closed", (data) => {
		const last = readState(roots).lastAuditAt;
		if (last && Date.now() - Date.parse(last) < DAY_MS) return;
		trigger(`card ${(data as { id?: string })?.id ?? "?"} closed`);
	});

	pi.on("input", async (event, ctx) => {
		if (event.text.trim().toLowerCase() !== "audit") {
			cancel("The user sent a message", "you sent a message");
			return { action: "continue" };
		}
		lastCtx = ctx;
		trigger("asked for");
		if (pending) ctx.ui.notify("Skill audit queued; it runs when the current turn ends.", "info");
		return { action: "handled" };
	});

	pi.registerCommand("audit", {
		description: "Run a skill audit of this conversation now",
		handler: async (_args, ctx) => {
			lastCtx = ctx;
			trigger("asked for");
			if (pending) ctx.ui.notify("Skill audit queued; it runs when the current turn ends.", "info");
		},
	});

	pi.registerTool({
		name: "skill_audit",
		label: "Skill audit",
		description:
			"Run a skill audit after this turn: a fork of this conversation proposes edits to AGENTS.md, skills and agent definitions, and its approval page lands on Workhub. " +
			"Nothing is written until skill_audit_apply. Do not wait for it.",
		parameters: Type.Object({}),
		execute: async (_id, _params, _signal, _onUpdate, ctx) => {
			lastCtx = ctx;
			trigger("asked for");
			return ok(running ? "A skill audit is already running." : "Skill audit queued; it runs when this turn ends.");
		},
	});

	pi.registerTool({
		name: PROPOSE_TOOL,
		label: "Skill propose",
		description:
			"Skill audit reviews only: propose one change to AGENTS.md, a skill file or an agent definition for the user's approval page. Nothing is written. " +
			"Read an existing file with read first; replace needs old text copied exactly from it.",
		parameters: Type.Object({
			target: Type.String({ description: "Absolute path of the file to change or create." }),
			op: Type.String({ description: "replace, append or create." }),
			old: Type.Optional(Type.String({ description: "replace only: the exact text now in the file, occurring once." })),
			new: Type.String({ description: "The replacement, the text to append, or the new file's content." }),
			why: Type.String({ description: "One plain line." }),
			category: Type.Optional(Type.String({ description: "stated-rule, procedure, repeated-mistake or stale." })),
			evidence: Type.Optional(Type.Array(Type.Object({ quote: Type.String(), source: Type.Optional(Type.String()) }), { description: "One to three short quotes copied from the conversation." })),
		}),
		execute: async () => err("skill_propose only works inside a skill audit review; use skill_audit to start one."),
	});

	pi.registerTool({
		name: "skill_audit_present",
		label: "Skill audit page",
		description: "Make (or remake) the Workhub approval page for a skill audit. The audit normally presents its own page; use this if the page was lost.",
		parameters: Type.Object({ auditId: Type.String({ description: "Audit id, e.g. 20261208-141500." }) }),
		execute: async (_id, params) => {
			const audit = readAuditFile(roots, params.auditId);
			if (!audit) return err(`no audit ${params.auditId}`);
			return ok(present(audit));
		},
	});

	pi.registerTool({
		name: "skill_audit_apply",
		label: "Skill audit apply",
		description:
			"Write the items the user ticked on a skill audit page, after he submits it. Pass the ids from his submitted answer (the apply list); ids they did not tick are refused. " +
			"Each change is applied only if the file still matches the proposal; others are skipped and reported. Every write is journaled and can be undone with skill_audit_undo.",
		parameters: Type.Object({
			auditId: Type.String({ description: "Audit id, e.g. 20261208-141500." }),
			ids: Type.Array(Type.String(), { description: "Ticked item ids, e.g. [\"P1\", \"P3\", \"A2\"]." }),
		}),
		execute: async (_id, params) => {
			if (!AUDIT_ID_RE.test(params.auditId)) return err("bad audit id");
			const audit = readAuditFile(roots, params.auditId);
			if (!audit) return err(`no audit ${params.auditId}`);
			// The user's submitted answer is the authority, not the ids in this call.
			const canvas = (globalThis as any)[Symbol.for("pi.canvas")] as CanvasRegistry | undefined;
			const page = canvas?.pageAnswer?.(pageId(params.auditId));
			if (!page) return err(`no Workhub page for audit ${params.auditId}; present it with skill_audit_present and wait for the user`);
			if (!page.answeredAt || page.answer === null) return err("The user has not submitted this audit's page yet; nothing applied");
			const ticked = tickedFromAnswer(page.answer);
			if (!ticked) return err("could not read the user's answer on the page; nothing applied");
			recordRejections(roots, audit, ticked);
			const requested = [...new Set(params.ids.map((i) => i.trim().toUpperCase()).filter(Boolean))];
			const notTicked = requested.filter((i) => !ticked.includes(i));
			const locked = readState(roots).locked ?? [];
			const lockedIds = requested.filter((i) => {
				const item = audit.proposals.find((p) => p.id === i) ?? audit.archive.find((a) => a.id === i);
				const t = item ? checkTarget(roots, item.target) : null;
				return !!t && t.ok && isLocked(locked, lockName(t));
			});
			const res = applyAudit(roots, params.auditId, requested.filter((i) => ticked.includes(i) && !lockedIds.includes(i)));
			if ("error" in res) return err(res.error);
			const lines = [
				...res.applied.map((a) => `applied ${a.id}: ${a.target} (undo: ${a.entryId})`),
				...res.skipped.map((s) => `skipped ${s.id}: ${s.reason}`),
				...lockedIds.map((i) => `skipped ${i}: its target is locked`),
				...notTicked.map((i) => `refused ${i}: The user did not tick it`),
				...ticked.filter((i) => !requested.includes(i)).map((i) => `not requested ${i}: The user ticked it`),
			];
			return ok(lines.join("\n") || "nothing to do");
		},
	});

	pi.registerTool({
		name: "skill_audit_undo",
		label: "Skill audit undo",
		description: "Undo skill audit changes from the journal: an audit id undoes all of that audit's applied items, an entry id (e.g. 20261208-141500-P3) undoes one. A file edited since the apply is left alone.",
		parameters: Type.Object({ id: Type.String({ description: "Audit id or journal entry id." }) }),
		execute: async (_id, params) => {
			const res = undo(roots, params.id.trim());
			if ("error" in res) return err(res.error);
			const lines = [...res.undone.map((u) => `undone ${u.entryId}: ${u.target}`), ...res.skipped.map((s) => `skipped ${s.entryId}: ${s.reason}`)];
			return ok(lines.join("\n") || "nothing to do");
		},
	});

	pi.registerTool({
		name: "skill_audit_lock",
		label: "Skill audit lock",
		description: "Lock or unlock a skill (folder name), an agent definition (file name) or AGENTS.md, as the user asks. A locked target is never proposed for change or archive.",
		parameters: Type.Object({
			name: Type.String({ description: "Skill folder name, agent file name (explorer.md) or AGENTS.md." }),
			unlock: Type.Optional(Type.Boolean({ description: "true to unlock." })),
		}),
		execute: async (_id, params) => {
			const name = params.name.trim();
			if (!name || /[\\/]/.test(name)) return err("give a bare name, not a path");
			const state = readState(roots);
			const rest = (state.locked ?? []).filter((l) => l.toLowerCase() !== name.toLowerCase());
			state.locked = params.unlock ? rest : [...rest, name];
			writeState(roots, state);
			return ok(`${name} ${params.unlock ? "unlocked" : "locked"}; locked now: ${state.locked.join(", ") || "none"}`);
		},
	});
}
