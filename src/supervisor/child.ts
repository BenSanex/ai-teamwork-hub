import { type ChildProcess, fork, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { type SupervisorConfig, stateFile } from "./config.ts";
import type { Logger } from "./log.ts";
import { ProcessTracker } from "./procs.ts";

export type ChildState = "starting" | "running" | "draining" | "stopping" | "backoff" | "stopped";

export interface LastExit {
	code: number | null;
	signal: NodeJS.Signals | null;
	at: string;
	expected: boolean;
}

export interface UpgradeResult {
	ok: boolean;
	at: string;
	error?: string;
}

export interface ChildStatus {
	state: ChildState;
	pid: number | null;
	generation: number;
	startedAt: string | null;
	restarts: number;
	lastExit: LastExit | null;
	sessionFile: string | null;
	lastUpgrade: UpgradeResult | null;
}

const READY_TIMEOUT_MS = 120_000;
const FORCE_KILL_TIMEOUT_MS = 15_000;
const MAX_BACKOFF_MS = 60_000;
const BACKOFF_RESET_AFTER_UP_MS = 60_000;

export class ChildManager {
	private readonly cfg: SupervisorConfig;
	private readonly log: Logger;
	private readonly onFirstReady: () => void;

	private proc: ChildProcess | null = null;
	private state: ChildState = "stopped";
	private pid: number | null = null;
	private generation = 0;
	private startedAt = 0;
	private restarts = 0;
	private backoffMs = 1000;
	private readyTimer: NodeJS.Timeout | null = null;
	private backoffTimer: NodeJS.Timeout | null = null;
	private lastExit: LastExit | null = null;
	private sessionFile: string | null = null;
	private lastUpgrade: UpgradeResult | null = null;
	private expectedExit = false;
	private stopRequested = false;
	private firstReadyFired = false;
	private restartPromise: Promise<void> | null = null;
	private exitResolvers: Array<() => void> = [];
	private drainResolvers: Array<() => void> = [];
	private stopping = false;
	private readonly tracker: ProcessTracker;

	constructor(cfg: SupervisorConfig, log: Logger, onFirstReady: () => void) {
		this.cfg = cfg;
		this.log = log;
		this.onFirstReady = onFirstReady;
		this.tracker = new ProcessTracker((text) => log.log("sup", text));
		this.sessionFile = this.loadPersisted();
	}

	private loadPersisted(): string | null {
		try {
			const raw = JSON.parse(fs.readFileSync(stateFile(this.cfg.agentDir), "utf8"));
			return typeof raw.sessionFile === "string" ? raw.sessionFile : null;
		} catch {
			return null;
		}
	}

	private persist(): void {
		try {
			fs.mkdirSync(path.dirname(stateFile(this.cfg.agentDir)), { recursive: true });
			fs.writeFileSync(
				stateFile(this.cfg.agentDir),
				JSON.stringify(
					{
						sessionFile: this.sessionFile,
						lastExit: this.lastExit,
						lastUpgrade: this.lastUpgrade,
						// Read back by sweepPrevious() on the next supervisor startup, to clean up a
						// previous generation left behind by a supervisor that died without exiting cleanly.
						hostPid: this.pid,
						hostStartedAt: this.pid !== null ? this.startedAt : null,
					},
					null,
					2,
				),
			);
		} catch {
			// best effort
		}
	}

	/** Sweeps whatever the previous supervisor generation left running, read from state.json.
	 * Called once at startup before the first start(); a clean previous shutdown already swept
	 * itself, so this is a no-op then (the process is gone, killOrphans finds nothing to kill). */
	async sweepPrevious(): Promise<void> {
		let raw: { hostPid?: unknown; hostStartedAt?: unknown } = {};
		try {
			raw = JSON.parse(fs.readFileSync(stateFile(this.cfg.agentDir), "utf8"));
		} catch {
			return;
		}
		const pid = typeof raw.hostPid === "number" ? raw.hostPid : null;
		const startedAt = typeof raw.hostStartedAt === "number" ? raw.hostStartedAt : null;
		if (pid === null || startedAt === null) return;
		this.tracker.track(pid, startedAt);
		await this.tracker.killOrphans();
	}

	status(): ChildStatus {
		return {
			state: this.state,
			pid: this.pid,
			generation: this.generation,
			startedAt: this.startedAt ? new Date(this.startedAt).toISOString() : null,
			restarts: this.restarts,
			lastExit: this.lastExit,
			sessionFile: this.sessionFile,
			lastUpgrade: this.lastUpgrade,
		};
	}

	setLastUpgrade(result: UpgradeResult): void {
		this.lastUpgrade = result;
		this.persist();
	}

	isIdleToStart(): boolean {
		return this.state === "stopped" || this.state === "backoff";
	}

	/** Runs scripts/setup-agent-dir.ts before the first start and before any post-upgrade start.
	 * Callers on the normal start path treat this best-effort (log and keep going with whatever
	 * agent dir already exists); the upgrade path records the outcome instead. */
	async setupAgentDir(): Promise<{ ok: boolean; error?: string }> {
		return new Promise((resolve) => {
			const child = spawn(process.execPath, [path.join(this.cfg.repoDir, "scripts", "setup-agent-dir.ts")], {
				cwd: this.cfg.repoDir,
				env: { ...process.env, WORKHUB_AGENT_DIR: this.cfg.agentDir, PI_CODING_AGENT_DIR: this.cfg.agentDir },
				windowsHide: true,
				stdio: ["ignore", "pipe", "pipe"],
			});
			child.stdout?.on("data", (d: Buffer) => this.log.log("sup", `setup-agent-dir: ${d.toString("utf8").trim()}`));
			child.stderr?.on("data", (d: Buffer) => this.log.log("sup", `setup-agent-dir!: ${d.toString("utf8").trim()}`));
			child.on("exit", (code) => {
				if (code !== 0) {
					const error = `setup-agent-dir exited with code ${code}`;
					this.log.log("sup", `${error}; continuing with existing agent dir`);
					return resolve({ ok: false, error });
				}
				resolve({ ok: true });
			});
			child.on("error", (err) => {
				this.log.log("sup", `setup-agent-dir failed: ${err.message}; continuing with existing agent dir`);
				resolve({ ok: false, error: err.message });
			});
		});
	}

	start(): void {
		if (this.proc || this.stopping) return;
		if (this.backoffTimer) {
			clearTimeout(this.backoffTimer);
			this.backoffTimer = null;
		}
		this.generation += 1;
		this.state = "starting";
		this.expectedExit = false;

		const env: NodeJS.ProcessEnv = {
			...process.env,
			PI_CODING_AGENT_DIR: this.cfg.agentDir,
			PI_CANVAS_PORT: String(this.cfg.canvasPort),
			WORKHUB_CHAT_PORT: String(this.cfg.chatPort),
			WORKHUB_PUBLIC_PORT: String(this.cfg.publicPort),
			WORKHUB_NO_OPEN: "1",
			WORKHUB_SUPERVISED: "1",
			WORKHUB_CWD: this.cfg.childCwd,
			// Set explicitly, not inherited: a supervisor started from inside a pi run would otherwise
			// hand the terminal pi's canvas dir and ports to the host.
			PI_CANVAS_DIR: path.join(this.cfg.agentDir, "canvas"),
			PI_CANVAS_SEED: path.join(this.cfg.agentDir, "workstreams.md"),
			CANVAS_HOST_PORT_HINT: String(this.cfg.chatPort),
			CANVAS_ORIGIN_PORT: String(this.cfg.canvasPort),
		};
		if (this.sessionFile) env.WORKHUB_RESUME_SESSION = this.sessionFile;

		const child = fork(path.join(this.cfg.repoDir, "src", "host.ts"), [], {
			cwd: this.cfg.childCwd,
			env,
			stdio: ["ignore", "pipe", "pipe", "ipc"],
			windowsHide: true,
		});
		this.proc = child;
		this.pid = child.pid ?? null;
		this.startedAt = Date.now();
		this.log.log("sup", `starting host (generation ${this.generation}, pid ${this.pid})`);

		child.stdout?.on("data", (d: Buffer) => this.log.log("host", d.toString("utf8")));
		child.stderr?.on("data", (d: Buffer) => this.log.log("host!", d.toString("utf8")));
		child.on("message", (msg: unknown) => this.onMessage(msg));
		if (this.pid) this.tracker.track(this.pid, this.startedAt);
		child.on("exit", (code, signal) => void this.onExit(code, signal));
		child.on("error", (err) => this.log.log("sup", `host process error: ${err.message}`));

		this.readyTimer = setTimeout(() => {
			this.log.log("sup", `host did not become ready within ${READY_TIMEOUT_MS / 1000}s; killing`);
			this.killTree();
		}, READY_TIMEOUT_MS);
	}

	private onMessage(msg: unknown): void {
		if (typeof msg !== "object" || msg === null || !("type" in msg)) return;
		const m = msg as { type: string; sessionFile?: string };
		if (m.type === "ready") {
			if (this.readyTimer) {
				clearTimeout(this.readyTimer);
				this.readyTimer = null;
			}
			this.state = "running";
			if (typeof m.sessionFile === "string") this.sessionFile = m.sessionFile;
			this.persist();
			this.log.log("sup", `host ready (generation ${this.generation}, pid ${this.pid})`);
			if (!this.firstReadyFired) {
				this.firstReadyFired = true;
				this.onFirstReady();
			}
		} else if (m.type === "session") {
			if (typeof m.sessionFile === "string") this.sessionFile = m.sessionFile;
			this.persist();
		} else if (m.type === "drained") {
			if (typeof m.sessionFile === "string") this.sessionFile = m.sessionFile;
			this.persist();
			for (const resolve of this.drainResolvers.splice(0)) resolve();
		}
	}

	private async onExit(code: number | null, signal: NodeJS.Signals | null): Promise<void> {
		if (this.readyTimer) {
			clearTimeout(this.readyTimer);
			this.readyTimer = null;
		}
		const wasUpMs = Date.now() - this.startedAt;
		this.lastExit = { code, signal, at: new Date().toISOString(), expected: this.expectedExit };
		this.persist();
		this.log.log("sup", `host exited (code ${code}, signal ${signal}, expected ${this.expectedExit})`);

		// Swept before anyone waiting on the exit (restart, stop) goes on, so a new host never
		// overlaps the old one's leftovers.
		await this.tracker.killOrphans();
		this.proc = null;
		this.pid = null;

		for (const resolve of this.drainResolvers.splice(0)) resolve();
		for (const resolve of this.exitResolvers.splice(0)) resolve();

		if (this.stopRequested) {
			this.state = "stopped";
			this.stopRequested = false;
			return;
		}
		if (this.expectedExit) {
			this.state = "stopped";
			return;
		}

		this.restarts += 1;
		if (wasUpMs > BACKOFF_RESET_AFTER_UP_MS) this.backoffMs = 1000;
		const delay = this.backoffMs;
		this.backoffMs = Math.min(this.backoffMs * 2, MAX_BACKOFF_MS);
		this.state = "backoff";
		this.log.log("sup", `restarting in ${delay}ms (restart #${this.restarts})`);
		this.backoffTimer = setTimeout(() => this.start(), delay);
	}

	private killTree(): void {
		if (!this.pid) return;
		try {
			spawn("taskkill", ["/PID", String(this.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
		} catch {
			// ignore
		}
	}

	private send(msg: { type: string }): void {
		try {
			this.proc?.send(msg);
		} catch {
			// child may already be gone
		}
	}

	private waitForExit(): Promise<void> {
		if (!this.proc) return Promise.resolve();
		return new Promise((resolve) => this.exitResolvers.push(resolve));
	}

	private waitForDrained(): Promise<void> {
		return new Promise((resolve) => this.drainResolvers.push(resolve));
	}

	private cancelDrainWait(): void {
		for (const resolve of this.drainResolvers.splice(0)) resolve();
	}

	private async waitWithForceKill(): Promise<void> {
		const exited = this.waitForExit();
		let timer: NodeJS.Timeout;
		const timeout = new Promise<"timeout">((resolve) => {
			timer = setTimeout(() => resolve("timeout"), FORCE_KILL_TIMEOUT_MS);
		});
		const winner = await Promise.race([exited.then(() => "exited" as const), timeout]);
		clearTimeout(timer!);
		if (winner === "timeout" && this.proc) {
			this.log.log("sup", "host did not exit in time; killing tree");
			this.killTree();
			await exited;
		}
	}

	/** Idle-gated by default (drain, wait for drained, then shutdown); force skips drain.
	 * Only one restart runs at a time; concurrent callers share the same promise. A manager that
	 * has been stopped stays stopped: restart() becomes a no-op. */
	async restart(opts: { force?: boolean; beforeStart?: () => Promise<void> } = {}): Promise<void> {
		if (this.stopping) return;
		if (this.restartPromise) {
			// Force restart while an idle-gated one waits for idle: stop waiting.
			if (opts.force && this.state === "draining") {
				this.log.log("sup", "force restart: skipping the wait for idle");
				this.cancelDrainWait();
			}
			return this.restartPromise;
		}
		this.restartPromise = this.doRestart(opts).finally(() => {
			this.restartPromise = null;
		});
		return this.restartPromise;
	}

	private async doRestart(opts: { force?: boolean; beforeStart?: () => Promise<void> }): Promise<void> {
		if (this.backoffTimer) {
			clearTimeout(this.backoffTimer);
			this.backoffTimer = null;
		}
		if (this.proc) {
			this.expectedExit = true;
			if (this.state === "running" && !opts.force) {
				this.state = "draining";
				this.log.log("sup", "draining host before restart");
				this.send({ type: "drain" });
				await this.waitForDrained();
			}
			if (this.proc) {
				this.state = "stopping";
				this.send({ type: "shutdown" });
				await this.waitWithForceKill();
			}
		}
		this.backoffMs = 1000;
		if (opts.beforeStart) await opts.beforeStart();
		if (this.stopping) return;
		this.start();
	}

	/** Shuts the child down and marks the manager stopped for good: start() and restart() become
	 * no-ops afterward. force skips the idle drain, cancelling one already in progress too. */
	async stop(opts: { force?: boolean } = {}): Promise<void> {
		this.stopping = true;
		if (this.backoffTimer) {
			clearTimeout(this.backoffTimer);
			this.backoffTimer = null;
		}
		this.stopRequested = true;
		if (!this.proc) {
			this.state = "stopped";
			this.stopRequested = false;
			return;
		}
		this.expectedExit = true;
		if (this.state === "draining" && opts.force) {
			this.cancelDrainWait();
		} else if (this.state === "running" && !opts.force) {
			this.state = "draining";
			this.send({ type: "drain" });
			await this.waitForDrained();
		} else if (this.state === "draining") {
			await this.waitForDrained();
		}
		if (this.proc) {
			this.state = "stopping";
			// Sending shutdown twice (e.g. a restart already in flight sent it) is harmless: the
			// host guards its own shutdown handler with shuttingDown.
			this.send({ type: "shutdown" });
			await this.waitWithForceKill();
		}
	}
}
