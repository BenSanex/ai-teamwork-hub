/**
 * Budget Guard: refuses new subagent/durable dispatches once 5-hour subscription usage
 * crosses a hard ceiling, so a long session can't blow through the whole 5h allowance
 * mid-ticket and leave nothing for the rest of the window.
 *
 * Reads the cached usage reading through extensions/subscription-footer's shared registry
 * (Symbol.for("pi.usage-limits")) - no import either way, same pattern as extensions/canvas's
 * feed registry and extensions/watchdog's read of it. If that extension isn't loaded, or the
 * reading is unavailable, the guard never blocks (unknown usage is not a reason to stop work).
 *
 * Exposes Symbol.for("pi.budget-guard") = { check(kind) } for extensions/subagent and
 * extensions/durable-subagent to call before dispatching. Steering an already-running lead
 * goes through a separate tool (steer_subagent) that this guard does not touch.
 *
 * Depth > 0 (subagent/worker processes) never fetch usage and never block: the guard is a
 * root-session-only concern, same as watchdog and canvas.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const DEPTH_ENV_VAR = "PI_SUBAGENT_DEPTH";
function getCurrentDepth(): number {
	const parsed = Number.parseInt(process.env[DEPTH_ENV_VAR] ?? "0", 10);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function envThreshold(name: string, fallback: number): number {
	const raw = process.env[name];
	if (!raw) return fallback;
	const parsed = Number(raw);
	// 0 is allowed on purpose: PI_BUDGET_BLOCK=0 is the manual "pause all dispatches" switch.
	return Number.isFinite(parsed) && parsed >= 0 && parsed <= 100 ? parsed : fallback;
}

const BUDGET_WARN = envThreshold("PI_BUDGET_WARN", 80);
const BUDGET_BLOCK = envThreshold("PI_BUDGET_BLOCK", 92);

// refresh() respects subscription-footer's own shared MIN_REFRESH_MS throttle and 429 backoff;
// this is just how old a cached reading may be before a guard check bothers asking for a newer
// one. Short enough that a usage spike is caught within a couple of tool calls.
const REFRESH_MAX_AGE_MS = 120_000;

const USAGE_LIMITS_KEY = Symbol.for("pi.usage-limits");
const BUDGET_GUARD_KEY = Symbol.for("pi.budget-guard");

// Survives /reload (this module is re-evaluated then), same reason as watchdog's run-state map:
// a plain module-level variable would forget which reset windows already got a notification and
// could re-fire the same one right after a reload.
const NOTIFY_STATE_KEY = Symbol.for("budget-guard.notify-state");
interface NotifyState {
	lastWarnReset: string | null;
	lastBlockReset: string | null;
}
const notifyState: NotifyState = ((globalThis as any)[NOTIFY_STATE_KEY] ??= { lastWarnReset: null, lastBlockReset: null });

interface UsageWindow {
	utilization: number;
	resetsAt: string | null;
}
interface UsageLimitsSnapshot {
	fiveHour: UsageWindow | null;
	sevenDay: UsageWindow | null;
	fetchedAt: number;
	stale: boolean;
}
interface UsageLimitsRegistry {
	get(): UsageLimitsSnapshot;
	refresh(maxAgeMs: number): Promise<UsageLimitsSnapshot>;
}

interface UsageReading {
	available: boolean;
	stale: boolean;
	fiveHour: number | null;
	resetsAt: string | null;
}

/** depth > 0 never fetches; the guard only acts for the root session. */
async function readUsage(): Promise<UsageReading> {
	if (getCurrentDepth() > 0) return { available: false, stale: false, fiveHour: null, resetsAt: null };
	const registry = (globalThis as any)[USAGE_LIMITS_KEY] as UsageLimitsRegistry | undefined;
	if (!registry) return { available: false, stale: false, fiveHour: null, resetsAt: null };
	try {
		const snap = await registry.refresh(REFRESH_MAX_AGE_MS);
		if (!snap.fiveHour || snap.fiveHour.utilization == null) {
			return { available: false, stale: snap.stale, fiveHour: null, resetsAt: null };
		}
		return { available: true, stale: snap.stale, fiveHour: snap.fiveHour.utilization, resetsAt: snap.fiveHour.resetsAt };
	} catch {
		// Cache missing or endpoint throttled: never block on unknown usage.
		return { available: false, stale: true, fiveHour: null, resetsAt: null };
	}
}

function formatTime(iso: string | null): string {
	if (!iso) return "unknown";
	const ms = new Date(iso).getTime();
	if (!Number.isFinite(ms)) return "unknown";
	return new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

interface BudgetCheckResult {
	ok: boolean;
	reason?: string;
	fiveHour: number | null;
	resetsAt: string | null;
}

async function checkBudget(_kind: "dispatch" | "resume"): Promise<BudgetCheckResult> {
	const reading = await readUsage();
	// Unknown (no footer extension, no cache yet, or endpoint throttled) never blocks.
	if (!reading.available || reading.fiveHour == null) {
		return { ok: true, fiveHour: null, resetsAt: null };
	}
	const pct = reading.fiveHour;
	if (pct >= BUDGET_BLOCK) {
		return {
			ok: false,
			reason: `5h usage at ${Math.round(pct)}% (>= ${BUDGET_BLOCK}%), resets at ${formatTime(reading.resetsAt)}`,
			fiveHour: pct,
			resetsAt: reading.resetsAt,
		};
	}
	return { ok: true, fiveHour: pct, resetsAt: reading.resetsAt };
}

(globalThis as any)[BUDGET_GUARD_KEY] = {
	check: (kind: "dispatch" | "resume") => checkBudget(kind),
};

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "budget_status",
		label: "Budget status",
		description:
			"Report current 5-hour subscription usage against the budget-guard thresholds: the percentage used, " +
			"when the window resets, and the warn/block thresholds. Use this when asked about usage budget or why " +
			"a dispatch was refused.",
		parameters: Type.Object({}),
		execute: async () => {
			const depth = getCurrentDepth();
			const text = (s: string) => ({ content: [{ type: "text" as const, text: s }] });
			if (depth > 0) {
				return text(`budget-guard is root-session only (this process is at depth ${depth}). WARN=${BUDGET_WARN}% BLOCK=${BUDGET_BLOCK}%`);
			}
			const reading = await readUsage();
			if (!reading.available || reading.fiveHour == null) {
				const why = (globalThis as any)[USAGE_LIMITS_KEY] ? "no 5h usage reading yet" : "subscription-footer extension not loaded";
				return text(`budget-guard: ${why}${reading.stale ? " (stale)" : ""}. WARN=${BUDGET_WARN}% BLOCK=${BUDGET_BLOCK}%`);
			}
			const pct = Math.round(reading.fiveHour);
			const state = pct >= BUDGET_BLOCK ? "BLOCKED" : pct >= BUDGET_WARN ? "WARN" : "ok";
			return text(
				`5h usage ${pct}% (${state}), resets ${formatTime(reading.resetsAt)}. WARN=${BUDGET_WARN}% BLOCK=${BUDGET_BLOCK}%` +
					(reading.stale ? " [stale reading]" : ""),
			);
		},
	});

	pi.on("agent_end", async (_event, ctx) => {
		if (!ctx.hasUI || getCurrentDepth() > 0) return;
		const reading = await readUsage();
		if (!reading.available || reading.fiveHour == null) return;
		const pct = reading.fiveHour;
		const resetKey = reading.resetsAt ?? "unknown";
		const resetTime = formatTime(reading.resetsAt);
		if (pct >= BUDGET_BLOCK) {
			if (notifyState.lastBlockReset !== resetKey) {
				notifyState.lastBlockReset = resetKey;
				ctx.ui.notify(`5h usage at ${Math.round(pct)}%: dispatches paused until ${resetTime}`, "error");
			}
		} else if (pct >= BUDGET_WARN) {
			if (notifyState.lastWarnReset !== resetKey) {
				notifyState.lastWarnReset = resetKey;
				ctx.ui.notify(`5h usage at ${Math.round(pct)}%, resets ${resetTime}; new dispatches stop at ${BUDGET_BLOCK}%`, "warning");
			}
		}
	});
}
