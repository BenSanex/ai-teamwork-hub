/**
 * Headless half of the terminal's subscription-footer: polls the claude.ai usage endpoint
 * (the one Claude Code's /usage reads) and publishes the reading on
 * Symbol.for("pi.usage-limits") for budget-guard and the canvas usage meters. No footer.
 *
 * The cache (and the shared refresh throttle) lives under this agent dir, not ~/.pi/agent, so
 * the workhub host never writes into the terminal pi's config.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

type LimitWindow = { utilization: number | null; resets_at: string | null } | null;
type Limits = { five_hour?: LimitWindow; seven_day?: LimitWindow };

const USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
// Refreshes after a reply lands and on budget-guard's request, at most once per
// MIN_REFRESH_MS, so an idle host never touches the endpoint.
const MIN_REFRESH_MS = 5 * 60_000;
const STALE_MS = 30 * 60_000;
const BACKOFF_MS = 5 * 60_000;
const CACHE_PATH = join(getAgentDir(), "tmp", "usage-cache.json");

let limits: Limits | null = null;
let fetchedAt = 0;
let lastAttempt = 0;
let backoffUntil = 0;

const USAGE_LIMITS_KEY = Symbol.for("pi.usage-limits");
type UsageWindow = { utilization: number; resetsAt: string | null } | null;
interface UsageLimitsSnapshot {
	fiveHour: UsageWindow;
	sevenDay: UsageWindow;
	fetchedAt: number;
	stale: boolean;
}

function toWindow(w: LimitWindow | undefined): UsageWindow {
	if (!w || w.utilization == null) return null;
	return { utilization: w.utilization, resetsAt: w.resets_at ?? null };
}

function usageSnapshot(): UsageLimitsSnapshot {
	loadCache();
	return {
		fiveHour: toWindow(limits?.five_hour),
		sevenDay: toWindow(limits?.seven_day),
		fetchedAt,
		stale: !fetchedAt || Date.now() - fetchedAt > STALE_MS,
	};
}

let refreshInFlight: Promise<void> | null = null;

async function ensureFresh(maxAgeMs: number): Promise<void> {
	loadCache();
	if (fetchedAt && Date.now() - fetchedAt < maxAgeMs) return;
	if (!refreshInFlight) {
		refreshInFlight = refreshLimits().finally(() => {
			refreshInFlight = null;
		});
	}
	await refreshInFlight;
}

function loadCache(): void {
	try {
		const c = JSON.parse(readFileSync(CACHE_PATH, "utf8"));
		if (c?.fetchedAt > fetchedAt) {
			limits = c.limits;
			fetchedAt = c.fetchedAt;
		}
		lastAttempt = Math.max(lastAttempt, c?.lastAttempt ?? 0);
		backoffUntil = Math.max(backoffUntil, c?.backoffUntil ?? 0);
	} catch {
		// No cache yet.
	}
}

function saveCache(): void {
	try {
		mkdirSync(dirname(CACHE_PATH), { recursive: true });
		writeFileSync(CACHE_PATH, JSON.stringify({ limits, fetchedAt, lastAttempt, backoffUntil }));
	} catch {
		// Best effort.
	}
}

async function refreshLimits(): Promise<void> {
	loadCache();
	const now = Date.now();
	if (now < backoffUntil) return;
	if (now - lastAttempt < MIN_REFRESH_MS) return;
	lastAttempt = now;
	saveCache();
	try {
		// Re-read every time: the Claude Code CLI rotates the token in place.
		const creds = JSON.parse(readFileSync(join(homedir(), ".claude", ".credentials.json"), "utf8"));
		const oauth = creds?.claudeAiOauth;
		if (!oauth?.accessToken || (oauth.expiresAt && oauth.expiresAt < now)) return;
		const res = await fetch(USAGE_URL, {
			headers: { Authorization: `Bearer ${oauth.accessToken}`, "anthropic-beta": "oauth-2025-04-20" },
			signal: AbortSignal.timeout(10_000),
		});
		if (res.status === 429) {
			const retryAfter = Number(res.headers.get("retry-after"));
			backoffUntil = Date.now() + (retryAfter > 0 ? retryAfter * 1000 : BACKOFF_MS);
			saveCache();
			return;
		}
		if (!res.ok) return;
		limits = (await res.json()) as Limits;
		fetchedAt = Date.now();
		saveCache();
	} catch {
		// Keep the last good reading.
	}
}

(globalThis as any)[USAGE_LIMITS_KEY] = {
	get: (): UsageLimitsSnapshot => usageSnapshot(),
	refresh: async (maxAgeMs: number): Promise<UsageLimitsSnapshot> => {
		await ensureFresh(maxAgeMs);
		return usageSnapshot();
	},
};

export default function (pi: ExtensionAPI) {
	// Subagent children run headless and must not poll too, or they stack into a 429.
	let root = false;
	pi.on("session_start", async (_event, ctx) => {
		if (!ctx.hasUI) return;
		root = true;
		void refreshLimits();
	});
	pi.on("agent_end", async () => {
		if (root) void refreshLimits();
	});
}
