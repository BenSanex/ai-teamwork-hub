/**
 * claude-web: web_search and web_fetch tools for pi.
 *
 * Why this exists: pi runs on the pi-claude-bridge provider, which starts
 * Claude Code with an empty built-in tool list (tools: []), so Claude's
 * native WebSearch/WebFetch are unreachable from pi since 2026-10-02 (see
 * pi-claude-bridge/src/index.ts). This extension recovers them by spawning a
 * short, isolated headless Claude Agent SDK query per call that is allowed to
 * use ONLY WebSearch/WebFetch, with no MCP servers, no session persistence,
 * and no project settings. Because it lives in our own extensions/ folder
 * (not inside pi-claude-bridge), bridge updates cannot silently remove it.
 *
 * To change the model: edit claude-web.json (created on first run next to
 * this file's agent dir, i.e. ~/.pi/agent/claude-web.json) and set "model",
 * or edit DEFAULT_CONFIG.model below.
 *
 * Invocation path: this imports @anthropic-ai/claude-agent-sdk directly by
 * absolute file path (via pathToFileURL), not by bare specifier. The
 * extension directory has no node_modules of its own and jiti's module
 * resolution (see pi-coding-agent/dist/core/extensions/loader.js) only
 * aliases pi's own packages and typebox, so a bare `import` of the SDK would
 * fail to resolve. The SDK package lives alongside pi-claude-bridge under
 * ~/.pi/agent/npm/node_modules, which we locate via getAgentDir().
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

interface ClaudeWebConfig {
	model: string;
	searchTimeoutMs: number;
	fetchTimeoutMs: number;
	maxResults: number;
}

const DEFAULT_CONFIG: ClaudeWebConfig = {
	model: "claude-haiku-5-5",
	searchTimeoutMs: 60_000,
	fetchTimeoutMs: 90_000,
	maxResults: 5,
};

const CONFIG_PATH = path.join(getAgentDir(), "claude-web.json");
const LOG_PATH = path.join(getAgentDir(), "claude-web.log");

function loadConfig(): ClaudeWebConfig {
	try {
		const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf-8"));
		return { ...DEFAULT_CONFIG, ...raw };
	} catch {
		// Missing or malformed config: write the defaults so the file exists
		// for the user to edit next time, but don't let a write failure
		// (read-only disk, permissions) block the tool call.
		try {
			fs.writeFileSync(CONFIG_PATH, JSON.stringify(DEFAULT_CONFIG, null, "\t") + "\n", "utf-8");
		} catch {}
		return { ...DEFAULT_CONFIG };
	}
}

function appendLog(line: string) {
	try {
		fs.appendFileSync(LOG_PATH, line + "\n", "utf-8");
	} catch {}
}

/**
 * The SDK is a dependency of pi-claude-bridge, installed under the agent's
 * npm workspace. Resolved and imported lazily (and cached) so a missing/
 * broken SDK install surfaces as a clean tool error instead of breaking
 * extension load for the whole session.
 */
let sdkPromise: Promise<typeof import("@anthropic-ai/claude-agent-sdk")> | undefined;
function loadSdk() {
	sdkPromise ??= (async () => {
		const sdkPath = path.join(getAgentDir(), "npm", "node_modules", "@anthropic-ai", "claude-agent-sdk", "sdk.mjs");
		if (!fs.existsSync(sdkPath)) {
			throw new Error(`claude-agent-sdk not found at ${sdkPath}`);
		}
		return import(pathToFileURL(sdkPath).href) as Promise<typeof import("@anthropic-ai/claude-agent-sdk")>;
	})();
	return sdkPromise;
}

interface HeadlessResult {
	text: string;
	usage?: { inputTokens: number; outputTokens: number; costUsd: number };
}

/**
 * Runs one isolated, tool-restricted headless Claude query and returns its
 * final result text. Throws on timeout, abort, or SDK/API error; callers
 * convert that into a tool error result.
 */
async function runHeadlessQuery(opts: {
	prompt: string;
	systemPrompt: string;
	model: string;
	timeoutMs: number;
	signal?: AbortSignal;
}): Promise<HeadlessResult> {
	const { query } = await loadSdk();

	// A dedicated temp cwd means no CLAUDE.md, no .claude/settings.json, and no
	// project MCP config can load for this query, regardless of where pi itself
	// is running.
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "claude-web-"));

	const controller = new AbortController();
	const onOuterAbort = () => controller.abort();
	opts.signal?.addEventListener("abort", onOuterAbort, { once: true });
	const timer = setTimeout(() => controller.abort(), opts.timeoutMs);

	try {
		const q = query({
			prompt: opts.prompt,
			options: {
				cwd,
				env: process.env,
				tools: ["WebSearch", "WebFetch"],
				permissionMode: "bypassPermissions",
				settingSources: [],
				skills: [],
				strictMcpConfig: true,
				persistSession: false,
				systemPrompt: opts.systemPrompt,
				model: opts.model,
				maxTurns: 4,
				abortController: controller,
			},
		});

		let finalText = "";
		let usage: HeadlessResult["usage"];
		for await (const message of q) {
			if (message.type === "result") {
				finalText = "result" in message ? ((message as { result?: string }).result ?? "") : "";
				const u = (message as { usage?: { input_tokens?: number; output_tokens?: number } }).usage;
				const cost = (message as { total_cost_usd?: number }).total_cost_usd;
				usage = {
					inputTokens: u?.input_tokens ?? 0,
					outputTokens: u?.output_tokens ?? 0,
					costUsd: cost ?? 0,
				};
			}
		}

		if (controller.signal.aborted) {
			throw new Error(`timed out after ${opts.timeoutMs}ms`);
		}
		if (!finalText) {
			throw new Error("headless query produced no result text");
		}
		return { text: finalText, usage };
	} finally {
		clearTimeout(timer);
		opts.signal?.removeEventListener("abort", onOuterAbort);
		fs.rm(cwd, { recursive: true, force: true }, () => {});
	}
}

const WebSearchParams = Type.Object({
	query: Type.String({ description: "Search query" }),
	max_results: Type.Optional(Type.Integer({ description: "Maximum number of results to return", minimum: 1, maximum: 20 })),
});

const WebFetchParams = Type.Object({
	url: Type.String({ description: "URL to fetch" }),
	prompt: Type.Optional(
		Type.String({ description: "Instruction for how to process the fetched page (default: return clean markdown of the main content)" }),
	),
});

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "web_search",
		label: "Web Search",
		description:
			"Search the web and return a compact list of results (title, URL, one-to-two-line snippet). " +
			"Runs via an isolated headless Claude query restricted to the WebSearch tool.",
		parameters: WebSearchParams,
		async execute(_toolCallId, params, signal) {
			const config = loadConfig();
			const maxResults = params.max_results ?? config.maxResults;
			const start = Date.now();
			try {
				const { text, usage } = await runHeadlessQuery({
					prompt:
						`Use the WebSearch tool to search for: ${params.query}\n\n` +
						`Return up to ${maxResults} results as plain text, one result per block, each formatted exactly as:\n` +
						"Title\nURL\nOne-to-two-line snippet\n\n" +
						"No headings, no numbering, no commentary, no markdown formatting beyond that.",
					systemPrompt: "You are a tool that searches the web and reports results plainly. Do not add commentary.",
					model: config.model,
					timeoutMs: config.searchTimeoutMs,
					signal,
				});
				appendLog(
					`${new Date().toISOString()} web_search ${Date.now() - start}ms ok tokens=${usage?.inputTokens ?? 0}/${usage?.outputTokens ?? 0} cost=${usage?.costUsd ?? 0}`,
				);
				return { content: [{ type: "text", text }] };
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				appendLog(`${new Date().toISOString()} web_search ${Date.now() - start}ms err ${message}`);
				return { content: [{ type: "text", text: `web_search failed: ${message}` }], isError: true };
			}
		},
	});

	pi.registerTool({
		name: "web_fetch",
		label: "Web Fetch",
		description:
			"Fetch a URL and return its content, processed per an optional prompt (default: clean markdown of the main content). " +
			"Runs via an isolated headless Claude query restricted to the WebFetch tool.",
		parameters: WebFetchParams,
		async execute(_toolCallId, params, signal) {
			const config = loadConfig();
			const instruction =
				params.prompt ?? "Return the main content of this page as clean markdown, preserving headings, lists, code blocks and links. No commentary.";
			const start = Date.now();
			try {
				const { text, usage } = await runHeadlessQuery({
					prompt: `Use the WebFetch tool on this URL: ${params.url}\n\nInstruction for WebFetch: ${instruction}\n\nReturn WebFetch's output verbatim, with no added commentary.`,
					systemPrompt: "You are a tool that fetches a URL via WebFetch and reports its output plainly. Do not add commentary.",
					model: config.model,
					timeoutMs: config.fetchTimeoutMs,
					signal,
				});
				appendLog(
					`${new Date().toISOString()} web_fetch ${Date.now() - start}ms ok tokens=${usage?.inputTokens ?? 0}/${usage?.outputTokens ?? 0} cost=${usage?.costUsd ?? 0}`,
				);
				return { content: [{ type: "text", text }] };
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				appendLog(`${new Date().toISOString()} web_fetch ${Date.now() - start}ms err ${message}`);
				return { content: [{ type: "text", text: `web_fetch failed: ${message}` }], isError: true };
			}
		},
	});
}
