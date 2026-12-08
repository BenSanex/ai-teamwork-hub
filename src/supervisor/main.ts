// Entry point: `node src/supervisor/main.ts [--port N] [--no-open]`. Owns the single-instance
// lock, the public loopback HTTP port (proxy + admin routes), the opt-in HTTPS listener with
// sign-in (WORKHUB_BIND), and the host child's lifecycle.
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { adminTokenFile, hostPort, loadConfig, loadRemoteConfig, lockFile, logFile, supervisorDir, type RemoteConfig } from "./config.ts";
import { createLogger, type Logger } from "./log.ts";
import { ChildManager } from "./child.ts";
import { LoginRateLimiter, SessionStore, loadOrCreateSecret, restrictToCurrentUser } from "./auth.ts";
import { createFrontHandler } from "./front.ts";

const cfg = loadConfig();
const lockPath = lockFile(cfg.agentDir);
let upgrading = false;

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** True only if the lock's pid is alive AND actually answering as that same supervisor: a
 * reused pid (process died, something else got the same pid later) would otherwise look alive. */
function probeSupervisor(port: number, pid: number): Promise<boolean> {
	return new Promise((resolve) => {
		const req = http.get({ host: "127.0.0.1", port, path: "/health", timeout: 2000 }, (res) => {
			const chunks: Buffer[] = [];
			res.on("data", (c: Buffer) => chunks.push(c));
			res.on("end", () => {
				try {
					const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
					resolve(data?.supervisor?.pid === pid);
				} catch {
					resolve(false);
				}
			});
			res.on("error", () => resolve(false));
		});
		req.on("timeout", () => {
			req.destroy();
			resolve(false);
		});
		req.on("error", () => resolve(false));
	});
}

async function acquireLock(port: number, log: Logger): Promise<void> {
	fs.mkdirSync(path.dirname(lockPath), { recursive: true });
	const write = (): void => {
		const fd = fs.openSync(lockPath, "wx");
		fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, port, startedAt: new Date().toISOString() }));
		fs.closeSync(fd);
	};
	// Two attempts: write, and (if a stale lock was in the way) once more after removing it.
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			write();
			return;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
		}
		let existing: { pid?: number; port?: number } = {};
		try {
			existing = JSON.parse(fs.readFileSync(lockPath, "utf8"));
		} catch {
			// corrupt lock: treat as stale
		}
		const pidAlive = typeof existing.pid === "number" && isAlive(existing.pid);
		const reallyRunning = pidAlive && typeof existing.port === "number" && (await probeSupervisor(existing.port, existing.pid!));
		if (reallyRunning) {
			const msg = `workhub already running (pid ${existing.pid}, port ${existing.port})`;
			log.log("sup", msg);
			console.error(msg);
			process.exit(1);
		}
		fs.rmSync(lockPath, { force: true });
	}
	throw new Error(`failed to acquire lock at ${lockPath} after removing a stale lock`);
}

function releaseLock(): void {
	try {
		const existing = JSON.parse(fs.readFileSync(lockPath, "utf8"));
		if (existing.pid === process.pid) fs.rmSync(lockPath, { force: true });
	} catch {
		// already gone
	}
}

async function openAppWindow(url: string, log: Logger): Promise<void> {
	const candidates = [
		process.env["ProgramFiles"] && path.join(process.env["ProgramFiles"], "Google", "Chrome", "Application", "chrome.exe"),
		process.env["ProgramFiles(x86)"] && path.join(process.env["ProgramFiles(x86)"], "Google", "Chrome", "Application", "chrome.exe"),
		process.env["LocalAppData"] && path.join(process.env["LocalAppData"], "Google", "Chrome", "Application", "chrome.exe"),
		process.env["ProgramFiles(x86)"] && path.join(process.env["ProgramFiles(x86)"], "Microsoft", "Edge", "Application", "msedge.exe"),
		process.env["ProgramFiles"] && path.join(process.env["ProgramFiles"], "Microsoft", "Edge", "Application", "msedge.exe"),
	].filter((p): p is string => typeof p === "string" && fs.existsSync(p));
	const browser = candidates[0];
	if (!browser) {
		log.log("sup", "no Chrome or Edge found; skipping app window");
		return;
	}
	try {
		const child = spawn(browser, [`--app=${url}`, "--window-size=1280,860"], { detached: true, stdio: "ignore", windowsHide: false });
		child.unref();
	} catch (err) {
		log.log("sup", `failed to open app window: ${err instanceof Error ? err.message : String(err)}`);
	}
}

async function runNpmInstall(log: Logger): Promise<{ ok: boolean; error?: string }> {
	// Avoid a shell when we can: run npm's own CLI script directly through the same node that is
	// running us. Falls back to `npm` on PATH (via a shell) if that file isn't where expected.
	const npmCliJs = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
	const direct = fs.existsSync(npmCliJs);
	const cmd = direct ? process.execPath : "npm";
	const args = direct ? [npmCliJs, "i"] : ["i"];
	return new Promise((resolve) => {
		const child = spawn(cmd, args, { cwd: cfg.repoDir, shell: !direct, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
		child.stdout?.on("data", (d: Buffer) => log.log("sup", `npm i: ${d.toString("utf8").trim()}`));
		child.stderr?.on("data", (d: Buffer) => log.log("sup", `npm i!: ${d.toString("utf8").trim()}`));
		child.on("exit", (code) => resolve(code === 0 ? { ok: true } : { ok: false, error: `npm i exited with code ${code}` }));
		child.on("error", (err) => resolve({ ok: false, error: err.message }));
	});
}

const log = createLogger(logFile(cfg.agentDir));

async function main(): Promise<void> {

	// Before the lock and the child: a bad remote config must start nothing.
	let remote: RemoteConfig | null = null;
	let tls: https.ServerOptions | null = null;
	try {
		remote = loadRemoteConfig(process.env, cfg.publicPort, cfg.agentDir);
		if (remote) tls = { cert: fs.readFileSync(remote.tlsCertFile), key: fs.readFileSync(remote.tlsKeyFile), minVersion: "TLSv1.2", handshakeTimeout: 10_000 };
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		log.log("sup", msg);
		console.error(msg);
		process.exit(1);
	}

	await acquireLock(cfg.publicPort, log);
	process.on("exit", releaseLock);

	log.log("sup", `supervisor starting (pid ${process.pid}, public port ${cfg.publicPort}, canvas ${cfg.canvasPort}, chat ${cfg.chatPort})`);
	fs.mkdirSync(supervisorDir(cfg.agentDir), { recursive: true });

	const adminToken = crypto.randomBytes(32).toString("base64url");
	const tokenFile = adminTokenFile(cfg.agentDir);
	const tokenTmp = `${tokenFile}.tmp`;
	try {
		fs.writeFileSync(tokenTmp, adminToken, { flag: "w" });
		restrictToCurrentUser(tokenTmp);
		fs.renameSync(tokenTmp, tokenFile);
	} catch (err) {
		// No token file: the CLI cannot use the token path, and the in-memory token matches nothing.
		log.log("sup", `warning: running without an admin token file: ${err instanceof Error ? err.message : String(err)}`);
		fs.rmSync(tokenTmp, { force: true });
		fs.rmSync(tokenFile, { force: true });
	}

	let appWindowOpened = false;
	const child = new ChildManager(cfg, log, () => {
		if (appWindowOpened || cfg.noOpen) return;
		appWindowOpened = true;
		void openAppWindow(`http://127.0.0.1:${cfg.publicPort}/`, log);
	});

	const startedAt = Date.now();
	const servers: http.Server[] = [];

	function closeAll(done: () => void): void {
		let open = servers.length;
		if (open === 0) return done();
		for (const s of servers) s.close(() => --open === 0 && done());
	}

	async function runUpgrade(): Promise<void> {
		const npmResult = await runNpmInstall(log);
		if (!npmResult.ok) log.log("sup", `upgrade: npm i failed: ${npmResult.error}`);
		const setupResult = await child.setupAgentDir();
		if (!setupResult.ok) log.log("sup", `upgrade: setup-agent-dir failed: ${setupResult.error}`);
		const ok = npmResult.ok && setupResult.ok;
		child.setLastUpgrade({
			ok,
			at: new Date().toISOString(),
			error: ok ? undefined : [npmResult.error, setupResult.error].filter((e): e is string => typeof e === "string").join("; "),
		});
	}

	const admin = {
		status: () => ({
			ok: true,
			child: child.status(),
			ports: { publicPort: cfg.publicPort, canvasPort: cfg.canvasPort, chatPort: cfg.chatPort },
			agentDir: cfg.agentDir,
			logFile: logFile(cfg.agentDir),
		}),
		logs: (n: number) => log.tail(n),
		restart(force: boolean): number {
			const generation = child.status().generation;
			if (child.isIdleToStart()) {
				child.start();
			} else {
				void child.restart({ force });
			}
			return generation;
		},
		async stop(force: boolean): Promise<void> {
			await child.stop({ force });
			releaseLock();
			closeAll(() => process.exit(0));
		},
		upgrade(): boolean {
			if (upgrading) return false;
			upgrading = true;
			void (async () => {
				try {
					// npm i touches node_modules a running host already has open (claude.exe et al. are
					// locked on Windows), so it only ever runs via beforeStart, between the old host
					// shutting down and the new one starting -- never against a live host.
					if (child.isIdleToStart()) {
						await runUpgrade();
						child.start();
					} else {
						await child.restart({ beforeStart: runUpgrade });
					}
				} finally {
					upgrading = false;
				}
			})();
			return true;
		},
	};

	const common = {
		publicPort: cfg.publicPort,
		canvasPort: cfg.canvasPort,
		chatPort: cfg.chatPort,
		child,
		admin,
		adminToken,
		startedAt,
		log: (text: string) => log.log("sup", text),
	};

	const loopbackHosts = [`127.0.0.1:${cfg.publicPort}`, `localhost:${cfg.publicPort}`];
	const loopback = http.createServer(
		createFrontHandler({
			...common,
			kind: "loopback",
			allowedHosts: loopbackHosts,
			allowedOrigins: loopbackHosts.map((h) => `http://${h}`),
		}),
	);
	servers.push(loopback);

	let remoteServer: https.Server | null = null;
	if (remote && tls) {
		const hosts = [remote.bind, ...remote.hostnames].map((h) => hostPort(h, cfg.publicPort).toLowerCase());
		const secret = loadOrCreateSecret(remote.secretFile);
		remoteServer = https.createServer(
			tls,
			createFrontHandler({
				...common,
				kind: "remote",
				allowedHosts: hosts,
				allowedOrigins: hosts.map((h) => `https://${h}`),
				auth: { secret, sessions: new SessionStore(remote.sessionsFile, secret), limiter: new LoginRateLimiter() },
			}),
		);
		remoteServer.headersTimeout = 30_000;
		remoteServer.requestTimeout = 60_000;
		servers.push(remoteServer);
	}

	function listen(server: http.Server, host: string): Promise<void> {
		return new Promise<void>((resolve, reject) => {
			server.once("error", (err: NodeJS.ErrnoException) => {
				if (err.code === "EADDRINUSE") {
					releaseLock();
					const msg = `workhub: port ${cfg.publicPort} is already in use`;
					log.log("sup", msg);
					console.error(msg);
					process.exit(1);
				}
				reject(err);
			});
			server.listen(cfg.publicPort, host, () => resolve());
		});
	}

	await listen(loopback, "127.0.0.1");
	log.log("sup", `listening on http://127.0.0.1:${cfg.publicPort}`);
	if (remote && remoteServer) {
		await listen(remoteServer, remote.bind);
		log.log("sup", `listening on https://${hostPort(remote.bind, cfg.publicPort)} (sign-in required)`);
	}

	await child.sweepPrevious();
	// Best-effort: failures are already logged inside; keep going with whatever agent dir exists.
	await child.setupAgentDir();
	child.start();

	let shuttingDown = false;
	async function shutdown(): Promise<void> {
		if (shuttingDown) return;
		shuttingDown = true;
		log.log("sup", "supervisor shutting down");
		setTimeout(() => process.exit(0), 20_000).unref();
		await child.stop({ force: true });
		releaseLock();
		closeAll(() => process.exit(0));
	}
	process.on("SIGINT", shutdown);
	process.on("SIGTERM", shutdown);
	process.on("SIGBREAK", shutdown);
}

main().catch((err) => {
	const msg = err instanceof Error ? err.message : String(err);
	log.log("sup", `refusing to start: ${msg}`);
	console.error(err instanceof Error ? err.stack ?? err.message : String(err));
	releaseLock();
	process.exit(1);
});
