/**
 * `/btw` — ask a side question without disturbing the main thread.
 *
 * Two properties make this a side channel rather than just another prompt:
 *
 * 1. The answer comes from `modelRegistry.complete()`, a direct model call that
 *    never enters the session. The main agent is not invoked and its turn is
 *    untouched, so asking while it works neither interrupts it nor queues
 *    behind it.
 * 2. The exchange is stored with `appendEntry()`, which by contract does not
 *    participate in LLM context. It renders in the transcript for you, and the
 *    main agent never sees it.
 *
 * The side thread can still *read* the main conversation, so "btw what was that
 * path again" works. Information flows one way: in, never out.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { uuidv7 } from "@earendil-works/pi-ai";
import { Container, Markdown, Text } from "@earendil-works/pi-tui";

const ENTRY_TYPE = "btw";

/** Characters of main-thread context handed to the side model. */
const CONTEXT_CAP = 24_000;

/** Prior side-channel turns kept for follow-ups like "and what about X?". */
const MAX_SIDE_TURNS = 8;

interface SideTurn {
	question: string;
	answer: string;
}

/**
 * Side-channel history for this session.
 *
 * Module-level rather than threaded through the command because pi hands the
 * handler a fresh context each invocation; rebuilt from session entries on
 * start so it survives a reload.
 */
let sideThread: SideTurn[] = [];

type ContentBlock = { type?: string; text?: string; name?: string };

function extractText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";

	const parts: string[] = [];
	for (const raw of content) {
		if (!raw || typeof raw !== "object") continue;
		const block = raw as ContentBlock;
		if (block.type === "text" && typeof block.text === "string") {
			parts.push(block.text);
		} else if (block.type === "toolCall" && typeof block.name === "string") {
			// Tool payloads are the bulk of a transcript and rarely what a side
			// question is about; the call's existence is the useful part.
			parts.push(`[tool: ${block.name}]`);
		}
	}
	return parts.join("\n");
}

/**
 * Condense the active branch into plain transcript text.
 *
 * Built from the newest entries backwards and then reversed, so when the cap
 * bites it drops the oldest turns rather than the most recent ones, which are
 * what a "btw" almost always refers to.
 */
function buildMainThreadContext(ctx: {
	sessionManager: { buildContextEntries: () => unknown[] };
}): string {
	let entries: unknown[];
	try {
		entries = ctx.sessionManager.buildContextEntries();
	} catch {
		return "";
	}

	const lines: string[] = [];
	let budget = CONTEXT_CAP;

	for (let i = entries.length - 1; i >= 0 && budget > 0; i--) {
		const entry = entries[i] as { message?: { role?: string; content?: unknown } };
		const role = entry?.message?.role;
		if (role !== "user" && role !== "assistant") continue;

		const text = extractText(entry.message?.content).trim();
		if (!text) continue;

		const line = `${role === "user" ? "User" : "Assistant"}: ${text}`;
		const clipped = line.length > budget ? `${line.slice(0, budget)}…` : line;
		lines.push(clipped);
		budget -= clipped.length;
	}

	return lines.reverse().join("\n\n");
}

function buildPrompt(question: string, mainContext: string): string {
	const sections: string[] = [
		"You are answering a side question from the user while a separate agent works in the main thread.",
		"Answer only the question. Be direct and brief — a couple of sentences or a short list.",
		"You cannot run tools or read files. If answering would require that, say so and suggest what to run.",
		"The main-thread transcript below is background only. Never continue that work, and never address the main agent.",
	];

	if (mainContext) {
		sections.push(`--- main thread (most recent last) ---\n${mainContext}\n--- end main thread ---`);
	}

	if (sideThread.length > 0) {
		const prior = sideThread
			.slice(-MAX_SIDE_TURNS)
			.map((turn) => `Q: ${turn.question}\nA: ${turn.answer}`)
			.join("\n\n");
		sections.push(`--- earlier side questions ---\n${prior}\n--- end earlier side questions ---`);
	}

	sections.push(`Question: ${question}`);
	return sections.join("\n\n");
}

/**
 * Markdown that degrades to plain text instead of crashing the TUI.
 *
 * Entry renderers run inside the main render loop, where an uncaught throw
 * kills pi with no way to recover the session. A stored answer should never
 * be able to do that.
 */
class SafeMarkdown extends Markdown {
	constructor(
		private readonly source: string,
		...rest: ConstructorParameters<typeof Markdown> extends [string, ...infer R] ? R : never
	) {
		super(source, ...rest);
	}

	override render(width: number): string[] {
		try {
			return super.render(width);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return [...new Text(this.source, 0, 0).render(width), `(markdown render failed: ${message})`];
		}
	}
}

/** Exposed for verification; not part of the extension's runtime surface. */
export const __internals = { buildMainThreadContext, buildPrompt };

export default function (pi: ExtensionAPI) {
	pi.registerEntryRenderer(ENTRY_TYPE, (entry, { expanded }, theme) => {
		const data = entry.data as { question?: string; answer?: string; error?: string };
		const container = new Container();

		container.addChild(new Text(`${theme.fg("accent", "btw")} ${theme.fg("dim", data.question ?? "")}`, 0, 0));

		if (data.error) {
			container.addChild(new Text(theme.fg("error", data.error), 0, 0));
			return container;
		}

		const answer = data.answer ?? "";
		// Collapsed view keeps a long answer from pushing the live conversation
		// off screen; Ctrl+O expands it like any other block.
		const shown = expanded || answer.length <= 600 ? answer : `${answer.slice(0, 600)}…\n\n*(Ctrl+O to expand)*`;
		container.addChild(new SafeMarkdown(shown, 0, 0, getMarkdownTheme()));
		return container;
	});

	// Restore the side thread after a reload so follow-ups keep working.
	pi.on("session_start", async (_event, ctx) => {
		sideThread = [];
		try {
			for (const entry of ctx.sessionManager.getEntries()) {
				const e = entry as { type?: string; customType?: string; data?: SideTurn };
				if (e.type === "custom" && e.customType === ENTRY_TYPE && e.data?.answer) {
					sideThread.push({ question: e.data.question, answer: e.data.answer });
				}
			}
		} catch {
			/* no history is fine; the side thread just starts empty */
		}
	});

	pi.registerCommand(ENTRY_TYPE, {
		description: "Ask a side question, answered without touching the main thread",
		handler: async (args, ctx) => {
			const question = args.trim();
			if (!question) {
				ctx.ui.notify("Usage: /btw <question>", "info");
				return;
			}

			const model = ctx.model;
			if (!model) {
				ctx.ui.notify("No active model to answer with.", "warning");
				return;
			}

			ctx.ui.setStatus(ENTRY_TYPE, "btw: thinking…");
			try {
				const response = await ctx.modelRegistry.complete(
					model,
					{
						messages: [
							{
								role: "user" as const,
								content: [{ type: "text" as const, text: buildPrompt(question, buildMainThreadContext(ctx)) }],
								timestamp: Date.now(),
							},
						],
					},
					{
						// A fresh sessionId keeps this off the main conversation's prompt
						// cache, so a side question cannot evict the agent's cached prefix.
						sessionId: uuidv7(),
						cacheRetention: "none",
					},
				);

				const answer = response.content
					.filter((c): c is { type: "text"; text: string } => c.type === "text")
					.map((c) => c.text)
					.join("\n")
					.trim();

				if (answer) {
					sideThread.push({ question, answer });
					if (sideThread.length > MAX_SIDE_TURNS) sideThread = sideThread.slice(-MAX_SIDE_TURNS);
				}

				pi.appendEntry(ENTRY_TYPE, { question, answer: answer || "(no answer returned)" });
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				pi.appendEntry(ENTRY_TYPE, { question, error: `btw failed: ${message}` });
			} finally {
				ctx.ui.setStatus(ENTRY_TYPE, undefined);
			}
		},
	});
}
