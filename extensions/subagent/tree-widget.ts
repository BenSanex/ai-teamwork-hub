/**
 * Live "who is running right now" widget, plus the picker that jumps into a run.
 *
 * Nested workers execute inside a child pi process, so the top-level TUI cannot
 * observe them directly. It learns about them the same way anything else does:
 * by reading the run registry, which every process in the tree writes to.
 */

import type { SubagentRun } from "./sessions.ts";
import { listRuns, listTreeRuns, SELF_RUN_ID } from "./sessions.ts";

const WIDGET_ID = "subagent-tree";

/** How long a finished run stays on screen so you can see how a dispatch ended. */
const SETTLE_MS = 8000;

/** Poll interval while anything is in flight. Cheap: a few small JSON reads. */
const POLL_MS = 700;

type Theme = { fg: (color: string, text: string) => string };
type Ui = {
	setWidget: (id: string, content: unknown, options?: { placement?: string }) => void;
	theme: Theme;
};

function statusIcon(run: SubagentRun, theme: Theme): string {
	if (run.status === "running") return theme.fg("warning", "⏳");
	return run.status === "failed" ? theme.fg("error", "✗") : theme.fg("success", "✓");
}

function elapsed(run: SubagentRun): string {
	const end = run.finishedAt ? new Date(run.finishedAt).getTime() : Date.now();
	const seconds = Math.max(0, Math.round((end - new Date(run.startedAt).getTime()) / 1000));
	if (seconds < 60) return `${seconds}s`;
	return `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, "0")}s`;
}

/**
 * Runs worth showing: anything still going, plus anything that finished very
 * recently so a completed dispatch does not vanish the instant it lands.
 */
function visibleRuns(): SubagentRun[] {
	const now = Date.now();
	// A resumed run keeps the root id of the session that first dispatched it, so
	// running runs are shown whatever tree they came from; settled ones only from ours.
	const ours = new Set(listTreeRuns(120).map((run) => run.sessionId));
	return listRuns(120).filter((run) => {
		if (run.status === "running") return true;
		if (!ours.has(run.sessionId)) return false;
		const finished = run.finishedAt ? new Date(run.finishedAt).getTime() : 0;
		return now - finished < SETTLE_MS;
	});
}

/**
 * Render the run forest as indented lines.
 *
 * Children hang off `parentRunId`. A run whose parent is not in the visible set
 * is promoted to a root so that a still-running worker never disappears just
 * because its lead has already settled out of the window.
 */
function renderLines(runs: SubagentRun[], theme: Theme): string[] {
	const byId = new Map(runs.map((r) => [r.sessionId, r]));
	const children = new Map<string | null, SubagentRun[]>();

	for (const run of runs) {
		const parent = run.parentRunId && byId.has(run.parentRunId) ? run.parentRunId : null;
		const siblings = children.get(parent) ?? [];
		siblings.push(run);
		children.set(parent, siblings);
	}

	for (const siblings of children.values()) {
		siblings.sort((a, b) => (a.startedAt < b.startedAt ? -1 : 1));
	}

	const lines: string[] = [];
	const walk = (parentId: string | null, depth: number) => {
		for (const run of children.get(parentId) ?? []) {
			const indent = "  ".repeat(depth);
			const branch = depth > 0 ? theme.fg("muted", "└─ ") : "";
			const name = run.tier === "lead" ? theme.fg("accent", run.sessionName) : run.sessionName;
			const timing = theme.fg("dim", elapsed(run));
			lines.push(`${indent}${branch}${statusIcon(run, theme)} ${name} ${timing}`);
			walk(run.sessionId, depth + 1);
		}
	};
	walk(null, 0);

	return lines;
}

/**
 * Polls the registry and keeps the widget in sync.
 *
 * Polling only runs while this process has a dispatch open. A local tool call
 * blocks until its child exits, so "nothing open locally" also means nothing is
 * running anywhere beneath this process.
 */
export class SubagentTreeMonitor {
	private active = 0;
	private timer: ReturnType<typeof setInterval> | null = null;
	private ui: Ui | null = null;

	attach(ui: Ui): void {
		this.ui = ui;
		// A /reload re-evaluates this module with `active` back at 0, but leads
		// dispatched by the previous evaluation are still running (session_shutdown
		// only aborts them on a real quit). Nothing in the new evaluation will call
		// begin() for them, so without this the widget stays blank until the next
		// dispatch. Poll while anything is running; the timer stops itself once the
		// run forest settles, exactly as it does after end().
		if (listRuns(120).some((run) => run.status === "running")) this.startTimer();
	}

	private startTimer(): void {
		this.render();
		if (this.timer) return;
		this.timer = setInterval(() => {
			this.render();
			// Started by attach() with no local dispatch to end(): stop on our own
			// once nothing is running, after the settle window has let it fade.
			if (this.active === 0 && !listRuns(120).some((run) => run.status === "running")) {
				setTimeout(() => {
					if (this.active === 0 && !listRuns(120).some((run) => run.status === "running")) {
						this.stopTimer();
						this.clearWidget();
					}
				}, SETTLE_MS).unref?.();
			}
		}, POLL_MS);
		// Never hold the process open for a status display.
		this.timer.unref?.();
	}

	detach(): void {
		this.stopTimer();
		this.clearWidget();
		this.ui = null;
	}

	/** Call when a dispatch starts. */
	begin(): void {
		this.active++;
		this.startTimer();
	}

	/** Call when a dispatch finishes, successfully or not. */
	end(): void {
		this.active = Math.max(0, this.active - 1);
		this.render();
		if (this.active === 0) {
			// Keep ticking briefly so finished runs settle out on their own.
			setTimeout(() => {
				if (this.active === 0) {
					this.stopTimer();
					this.clearWidget();
				}
			}, SETTLE_MS).unref?.();
		}
	}

	private stopTimer(): void {
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = null;
		}
	}

	private clearWidget(): void {
		this.ui?.setWidget(WIDGET_ID, undefined);
	}

	private render(): void {
		const ui = this.ui;
		if (!ui) return;

		const runs = visibleRuns();
		if (runs.length === 0) {
			this.clearWidget();
			return;
		}

		const theme = ui.theme;
		const running = runs.filter((r) => r.status === "running").length;
		const header = theme.fg(
			"muted",
			running > 0 ? `agents · ${running} running · ctrl+alt+a to open one` : "agents · ctrl+alt+a to open one",
		);

		ui.setWidget(WIDGET_ID, [header, ...renderLines(runs, theme)], { placement: "belowEditor" });
	}
}

/** Relative age, so the picker reads as "which run was that" rather than a timestamp. */
function formatAge(iso: string): string {
	const ms = Date.now() - new Date(iso).getTime();
	if (!Number.isFinite(ms) || ms < 0) return "";
	const minutes = Math.floor(ms / 60000);
	if (minutes < 1) return "just now";
	if (minutes < 60) return `${minutes}m ago`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours}h ago`;
	return `${Math.floor(hours / 24)}d ago`;
}

/**
 * Order runs for the picker.
 *
 * Leads own a whole ticket and are the ones worth reattaching to; a worker's
 * context is usually disposable. Running entries come first either way, since
 * those are what the widget just showed you.
 */
export function orderForPicker(runs: SubagentRun[]): SubagentRun[] {
	const rank = (run: SubagentRun) => {
		if (run.status === "running") return run.tier === "lead" ? 0 : 1;
		return run.tier === "lead" ? 2 : 3;
	};
	return [...runs].sort((a, b) => {
		const diff = rank(a) - rank(b);
		if (diff !== 0) return diff;
		return a.startedAt < b.startedAt ? 1 : -1;
	});
}

export function describeRun(run: SubagentRun): string {
	const icon = run.status === "running" ? "⏳" : run.status === "failed" ? "✗" : "✓";
	const tier = run.tier === "lead" ? "lead" : "worker";
	const task = run.task.replace(/\s+/g, " ").slice(0, 52);
	return `${icon} ${run.sessionName} [${tier}] · ${formatAge(run.startedAt)} · ${task}`;
}

/**
 * Runs that can be reattached, excluding this process's own session.
 *
 * Reopening your own session from inside it would attach a second pi to a file
 * this one is still writing.
 */
export function reattachableRuns(limit = 60): SubagentRun[] {
	return orderForPicker(listTreeRuns(limit).filter((r) => r.sessionId !== SELF_RUN_ID));
}
