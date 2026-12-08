/**
 * Agent discovery and configuration.
 *
 * Extended from the stock pi example to read Claude Code agent definitions
 * (~/.claude/agents, .claude/agents) alongside pi-native ones, translating
 * Claude tool names and model aliases into their pi equivalents.
 *
 * Also adds a two-tier delegation model via the `tier` frontmatter field:
 *   tier: lead    -> may spawn its own subagents (depth 1)
 *   tier: worker  -> leaf agent, cannot delegate further (default)
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CONFIG_DIR_NAME, getAgentDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";

export type AgentScope = "user" | "project" | "both";
export type AgentTier = "lead" | "worker";

export interface AgentConfig {
	name: string;
	description: string;
	tools?: string[];
	model?: string;
	systemPrompt: string;
	source: "user" | "project";
	/** Which ecosystem the definition came from. Diagnostic only. */
	origin: "pi" | "claude";
	/** Leads may delegate to their own subagents; workers are leaves. */
	tier: AgentTier;
	filePath: string;
}

export interface AgentDiscoveryResult {
	agents: AgentConfig[];
	projectAgentsDir: string | null;
}

type AgentFrontmatter = {
	name?: unknown;
	description?: unknown;
	tools?: unknown;
	model?: unknown;
	tier?: unknown;
};

/** Name of the delegation tool, appended to every lead's allowlist. */
export const SUBAGENT_TOOL_NAME = "subagent";

/**
 * Claude Code tool names -> pi tool names.
 *
 * Pi ships only read/write/edit/bash, so Claude's dedicated search tools fold
 * into bash and its orchestration tools drop out entirely. `null` means "drop":
 * the capability has no pi equivalent, and silently keeping the name would
 * produce an allowlist entry that matches nothing.
 */
const CLAUDE_TOOL_MAP: Record<string, string | null> = {
	read: "read",
	write: "write",
	edit: "edit",
	multiedit: "edit",
	notebookedit: "edit",
	bash: "bash",
	bashoutput: "bash",
	killshell: "bash",
	powershell: "powershell",
	glob: "bash",
	grep: "bash",
	ls: "bash",
	// Provided by the claude-web extension (web_search/web_fetch tools).
	webfetch: "web_fetch",
	websearch: "web_search",
	// Claude-internal orchestration and MCP plumbing.
	task: null,
	taskcreate: null,
	taskget: null,
	tasklist: null,
	taskstop: null,
	taskupdate: null,
	todowrite: null,
	listmcpresourcestool: null,
	readmcpresourcetool: null,
	slashcommand: null,
	askuserquestion: null,
};

/**
 * Claude model aliases -> pi model ids on the claude-bridge provider.
 *
 * Claude agent files say `model: haiku`; pi needs a resolvable id. Overridable
 * through subagent-config.json so this does not rot every time the roster moves.
 */
const DEFAULT_MODEL_MAP: Record<string, string> = {
	haiku: "claude-bridge/claude-haiku-5-5",
	sonnet: "claude-bridge/claude-sonnet-5-5",
	opus: "claude-bridge/claude-opus-5-5",
	fable: "claude-bridge/claude-fable-5-2",
	mythos: "claude-bridge/claude-mythos-5-1",
	"claude-mythos-5-1": "claude-bridge/claude-mythos-5-1",
	// `inherit` is Claude's "use the parent's model"; pi expresses that by
	// omitting --model, which the caller does when model is undefined.
	inherit: "",
};

interface SubagentConfig {
	modelMap: Record<string, string>;
	toolMap: Record<string, string | null>;
}

let cachedConfig: SubagentConfig | null = null;

function loadConfig(): SubagentConfig {
	if (cachedConfig) return cachedConfig;

	const config: SubagentConfig = {
		modelMap: { ...DEFAULT_MODEL_MAP },
		toolMap: { ...CLAUDE_TOOL_MAP },
	};

	const configPath = path.join(getAgentDir(), "subagent-config.json");
	try {
		const raw = JSON.parse(fs.readFileSync(configPath, "utf-8")) as Partial<SubagentConfig>;
		if (raw.modelMap) Object.assign(config.modelMap, raw.modelMap);
		if (raw.toolMap) Object.assign(config.toolMap, raw.toolMap);
	} catch {
		// No override file, or it is unreadable/malformed. Defaults stand:
		// a broken config must not take down agent discovery.
	}

	cachedConfig = config;
	return config;
}

/**
 * Normalize a frontmatter `tools` value to a list of pi tool names.
 *
 * Both spellings are valid YAML and both are in use:
 *
 *     tools: read, bash        # string
 *     tools: [read, bash]      # array
 *
 * so accept either. Anything else yields no tools rather than throwing: this
 * runs inside agent discovery, where a single bad file must not take down every
 * other agent in the same directory.
 */
function parseToolList(value: unknown, origin: "pi" | "claude"): string[] | undefined {
	const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
	const names = raw
		.filter((t): t is string => typeof t === "string")
		.map((t) => t.trim())
		.filter(Boolean);

	if (names.length === 0) return undefined;

	// pi-native files already name pi tools; only Claude files need translation.
	if (origin === "pi") return names;

	const { toolMap } = loadConfig();
	const translated = new Set<string>();
	for (const name of names) {
		const mapped = toolMap[name.toLowerCase()];
		if (mapped === null) continue;
		translated.add(mapped ?? name);
	}

	// An allowlist that translated down to nothing would hand the agent zero
	// tools. Returning undefined instead means "inherit the default toolset",
	// which is the safer reading of a Claude file full of unmappable names.
	return translated.size > 0 ? Array.from(translated) : undefined;
}

function resolveModel(value: unknown, origin: "pi" | "claude"): string | undefined {
	if (typeof value !== "string") return undefined;
	const raw = value.trim();
	if (!raw) return undefined;

	const { modelMap } = loadConfig();
	const mapped = modelMap[raw.toLowerCase()];
	if (mapped !== undefined) return mapped || undefined;

	// pi files may name a model id directly. A Claude file naming something
	// unmapped is more likely a Claude-only id than a valid pi one, so fall
	// back to inheriting the dispatcher's model rather than failing the spawn.
	return origin === "pi" ? raw : undefined;
}

function parseTier(value: unknown): AgentTier {
	return typeof value === "string" && value.trim().toLowerCase() === "lead" ? "lead" : "worker";
}

function loadAgentsFromDir(dir: string, source: "user" | "project", origin: "pi" | "claude"): AgentConfig[] {
	const agents: AgentConfig[] = [];

	if (!fs.existsSync(dir)) {
		return agents;
	}

	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return agents;
	}

	for (const entry of entries) {
		if (!entry.name.endsWith(".md")) continue;
		if (!entry.isFile() && !entry.isSymbolicLink()) continue;

		const filePath = path.join(dir, entry.name);
		let content: string;
		try {
			content = fs.readFileSync(filePath, "utf-8");
		} catch {
			continue;
		}

		const { frontmatter, body } = parseFrontmatter<AgentFrontmatter>(content);

		if (typeof frontmatter.name !== "string" || typeof frontmatter.description !== "string") {
			continue;
		}

		const tier = parseTier(frontmatter.tier);
		const tools = parseToolList(frontmatter.tools, origin);

		// A lead with an explicit allowlist needs the delegation tool in it, or
		// it cannot reach its own team. Leads without an allowlist get every
		// tool anyway, so there is nothing to add.
		if (tier === "lead" && tools && !tools.includes(SUBAGENT_TOOL_NAME)) {
			tools.push(SUBAGENT_TOOL_NAME);
		}

		agents.push({
			name: frontmatter.name,
			description: frontmatter.description,
			tools,
			model: resolveModel(frontmatter.model, origin),
			systemPrompt: body,
			source,
			origin,
			tier,
			filePath,
		});
	}

	return agents;
}

function isDirectory(p: string): boolean {
	try {
		return fs.statSync(p).isDirectory();
	} catch {
		return false;
	}
}

function findNearestDir(cwd: string, ...segments: string[]): string | null {
	let currentDir = cwd;
	while (true) {
		const candidate = path.join(currentDir, ...segments);
		if (isDirectory(candidate)) return candidate;

		const parentDir = path.dirname(currentDir);
		if (parentDir === currentDir) return null;
		currentDir = parentDir;
	}
}

export function discoverAgents(cwd: string, scope: AgentScope): AgentDiscoveryResult {
	const piUserDir = path.join(getAgentDir(), "agents");
	const claudeUserDir = path.join(os.homedir(), ".claude", "agents");

	const piProjectDir = findNearestDir(cwd, CONFIG_DIR_NAME, "agents");
	const claudeProjectDir = findNearestDir(cwd, ".claude", "agents");

	const wantUser = scope !== "project";
	const wantProject = scope !== "user";

	// Order matters: later entries win in the dedupe below. Claude first so a
	// pi-native file of the same name overrides it, and project over user.
	const userAgents = wantUser
		? [...loadAgentsFromDir(claudeUserDir, "user", "claude"), ...loadAgentsFromDir(piUserDir, "user", "pi")]
		: [];
	const projectAgents = wantProject
		? [
				...(claudeProjectDir ? loadAgentsFromDir(claudeProjectDir, "project", "claude") : []),
				...(piProjectDir ? loadAgentsFromDir(piProjectDir, "project", "pi") : []),
			]
		: [];

	const agentMap = new Map<string, AgentConfig>();
	for (const agent of userAgents) agentMap.set(agent.name, agent);
	for (const agent of projectAgents) agentMap.set(agent.name, agent);

	return {
		agents: Array.from(agentMap.values()),
		projectAgentsDir: piProjectDir ?? claudeProjectDir,
	};
}

export function formatAgentList(agents: AgentConfig[], maxItems: number): { text: string; remaining: number } {
	if (agents.length === 0) return { text: "none", remaining: 0 };
	const listed = agents.slice(0, maxItems);
	const remaining = agents.length - listed.length;
	return {
		text: listed.map((a) => `${a.name} (${a.source}, ${a.tier}): ${a.description}`).join("; "),
		remaining,
	};
}
