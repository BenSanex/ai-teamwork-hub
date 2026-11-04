// Entry point: `node src/supervisor/main.ts [--port N] [--no-open]`. Owns the single-instance
// lock, the public HTTP port (proxy + admin routes), and the host child's lifecycle.
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { canvasTokenFile, lockFile, loadConfig, logFile, supervisorDir } from "./config.ts";
import { createLogger, type Logger } from "./log.ts";
import { ChildManager } from "./child.ts";
import { proxyRequest } from "./proxy.ts";
import { ADMIN_JS, INJECT_JS, renderStatusPage } from "./assets.ts";
import { tokenMatches } from "./token.ts";

const cfg = loadConfig();
const lockPath = lockFile(cfg.agentDir);
let upgrading = false;

function send(res: http.ServerResponse, status: number, body: string, contentType = "text/plain; charset=utf-8"): void {
	res.writeHead(status, { "Content-Type": contentType, "Content-Length": Buffer.byteLength(body) });
	res.end(body);
}

function sendJson(res: http.ServerResponse, status: number, value: unknown): void {
	send(res, status, JSON.stringify(value), "application/json; charset=utf-8");
}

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

function readToken(): string | null {
	try {
		const raw = fs.readFileSync(canvasTokenFile(cfg.agentDir), "utf8").trim();
		return /^[0-9a-f]{64}$/.test(raw) ? raw : null;
	} catch {
		return null;
	}
}

function ensureToken(): string {
	const existing = readToken();
	if (existing) return existing;
	const token = crypto.randomBytes(32).toString("hex");
	const file = canvasTokenFile(cfg.agentDir);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, token, { encoding: "utf8", mode: 0o600 });
	return token;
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

async function main(): Promise<void> {
	const log = createLogger(logFile(cfg.agentDir));
	await acquireLock(cfg.publicPort, log);
	process.on("exit", releaseLock);

	log.log("sup", `supervisor starting (pid ${process.pid}, public port ${cfg.publicPort}, canvas ${cfg.canvasPort}, chat ${cfg.chatPort})`);
	fs.mkdirSync(supervisorDir(cfg.agentDir), { recursive: true });

	let appWindowOpened = false;
	const child = new ChildManager(cfg, log, () => {
		if (appWindowOpened || cfg.noOpen) return;
		appWindowOpened = true;
		const token = ensureToken();
		void openAppWindow(`http://127.0.0.1:${cfg.publicPort}/?t=${token}`, log);
	});

	const startedAt = Date.now();

	const server = http.createServer((req, res) => {
		handle(req, res).catch((err) => {
			log.log("sup", `request handler error: ${err instanceof Error ? err.message : String(err)}`);
			try {
				if (!res.headersSent) sendJson(res, 500, { ok: false, error: "server error" });
				else res.end();
			} catch {
				// ignore
			}
		});
	});

	function hostOk(req: http.IncomingMessage): boolean {
		const h = req.headers.host;
		return h === `127.0.0.1:${cfg.publicPort}` || h === `localhost:${cfg.publicPort}`;
	}

	function originOk(origin: string): boolean {
		return origin === `http://127.0.0.1:${cfg.publicPort}` || origin === `http://localhost:${cfg.publicPort}`;
	}

	function setSecurityHeaders(res: http.ServerResponse): void {
		res.setHeader("X-Content-Type-Options", "nosniff");
		res.setHeader("Referrer-Policy", "no-referrer");
	}

	function setCommonHeaders(res: http.ServerResponse): void {
		res.setHeader("Cache-Control", "no-store");
		res.setHeader(
			"Content-Security-Policy",
			"default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
		);
	}

	function readBody(req: http.IncomingMessage): Promise<string> {
		return new Promise((resolve, reject) => {
			const chunks: Buffer[] = [];
			req.on("data", (c: Buffer) => chunks.push(c));
			req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
			req.on("error", reject);
		});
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

	async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
		if (!hostOk(req)) return void sendJson(res, 403, { ok: false, error: "forbidden" });
		const origin = req.headers.origin;
		if (typeof origin === "string" && !originOk(origin)) return void sendJson(res, 403, { ok: false, error: "forbidden" });

		const method = req.method ?? "GET";
		const url = new URL(req.url ?? "/", `http://127.0.0.1:${cfg.publicPort}`);
		const pathname = url.pathname;
		const own = pathname === "/health" || pathname === "/admin" || pathname.startsWith("/admin/") || pathname.startsWith("/__workhub/");
		setSecurityHeaders(res);
		// Proxied responses keep the canvas's own CSP/cache headers: this CSP would block its chat-port fetches.
		if (own) setCommonHeaders(res);

		if (pathname === "/health") {
			return void sendJson(res, 200, {
				ok: true,
				supervisor: { pid: process.pid, port: cfg.publicPort, uptimeSec: Math.floor((Date.now() - startedAt) / 1000) },
				child: (({ state, pid, generation, restarts }) => ({ state, pid, generation, restarts }))(child.status()),
			});
		}

		if (pathname === "/__workhub/admin.js") {
			return void send(res, 200, ADMIN_JS, "text/javascript; charset=utf-8");
		}
		if (pathname === "/__workhub/inject.js") {
			return void send(res, 200, INJECT_JS, "text/javascript; charset=utf-8");
		}

		const token = readToken();
		const headerToken = req.headers["x-workhub-token"];
		const queryToken = url.searchParams.get("t");
		const presentedHeader = typeof headerToken === "string" ? headerToken : undefined;

		if (pathname === "/admin/status") {
			if (!tokenMatches(presentedHeader ?? queryToken ?? undefined, token ?? "")) return void sendJson(res, 401, { ok: false, error: "unauthorized" });
			return void sendJson(res, 200, {
				ok: true,
				child: child.status(),
				ports: { publicPort: cfg.publicPort, canvasPort: cfg.canvasPort, chatPort: cfg.chatPort },
				agentDir: cfg.agentDir,
				logFile: logFile(cfg.agentDir),
			});
		}
		if (pathname === "/admin/logs") {
			if (!tokenMatches(presentedHeader ?? queryToken ?? undefined, token ?? "")) return void sendJson(res, 401, { ok: false, error: "unauthorized" });
			const n = Math.max(1, Math.min(500, Number(url.searchParams.get("n")) || 200));
			return void send(res, 200, log.tail(n).join("\n") + "\n");
		}
		if (pathname === "/admin/restart" && method === "POST") {
			if (!tokenMatches(presentedHeader, token ?? "")) return void sendJson(res, 401, { ok: false, error: "unauthorized" });
			const body = await readBody(req).catch(() => "");
			let force = false;
			try {
				force = Boolean(JSON.parse(body || "{}").force);
			} catch {
				// ignore malformed body, default force=false
			}
			const generation = child.status().generation;
			sendJson(res, 202, { ok: true, generation });
			if (child.isIdleToStart()) {
				child.start();
			} else {
				void child.restart({ force });
			}
			return;
		}
		if (pathname === "/admin/stop" && method === "POST") {
			if (!tokenMatches(presentedHeader, token ?? "")) return void sendJson(res, 401, { ok: false, error: "unauthorized" });
			const body = await readBody(req).catch(() => "");
			let force = false;
			try {
				force = Boolean(JSON.parse(body || "{}").force);
			} catch {
				// ignore malformed body, default force=false
			}
			sendJson(res, 202, { ok: true });
			await child.stop({ force });
			releaseLock();
			server.close(() => process.exit(0));
			return;
		}
		if (pathname === "/admin/upgrade" && method === "POST") {
			if (!tokenMatches(presentedHeader, token ?? "")) return void sendJson(res, 401, { ok: false, error: "unauthorized" });
			if (upgrading) return void sendJson(res, 409, { ok: false, error: "upgrade already running" });
			upgrading = true;
			sendJson(res, 202, { ok: true });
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
			return;
		}
		if ((pathname === "/admin/" || pathname === "/admin") && method === "GET") {
			if (!tokenMatches(queryToken ?? undefined, token ?? "")) return void sendJson(res, 401, { ok: false, error: "unauthorized" });
			return void send(res, 200, renderStatusPage(token!), "text/html; charset=utf-8");
		}

		return proxyRequest(req, res, { canvasPort: cfg.canvasPort, child, getToken: readToken });
	}

	await new Promise<void>((resolve, reject) => {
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
		server.listen(cfg.publicPort, "127.0.0.1", () => resolve());
	});
	log.log("sup", `listening on http://127.0.0.1:${cfg.publicPort}`);

	ensureToken();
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
		server.close(() => process.exit(0));
	}
	process.on("SIGINT", shutdown);
	process.on("SIGTERM", shutdown);
	process.on("SIGBREAK", shutdown);
}

main().catch((err) => {
	console.error(err instanceof Error ? err.stack ?? err.message : String(err));
	releaseLock();
	process.exit(1);
});
