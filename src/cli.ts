// `workhub` CLI: start/stop/restart/upgrade/status/logs against the supervisor's HTTP admin
// API. Shares config.ts with the supervisor so ports and the agent dir always agree.
import * as fs from "node:fs";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { canvasTokenFile, lockFile, loadConfig, logFile } from "./supervisor/config.ts";

const argv = process.argv.slice(3);
const cfg = loadConfig(argv);

function lockFilePort(): number | null {
	try {
		const lock = JSON.parse(fs.readFileSync(lockFile(cfg.agentDir), "utf8"));
		const port = Number(lock.port);
		return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
	} catch {
		return null;
	}
}

// loadConfig() already falls back to a default port; only prefer the lock file's port when the
// caller gave neither --port nor WORKHUB_PORT, so a running supervisor can still be reached.
const hasExplicitPort = argv.includes("--port") || typeof process.env.WORKHUB_PORT === "string";
const resolvedPort = hasExplicitPort ? cfg.publicPort : (lockFilePort() ?? cfg.publicPort);
const baseUrl = `http://127.0.0.1:${resolvedPort}`;

function readToken(): string | null {
	try {
		const raw = fs.readFileSync(canvasTokenFile(cfg.agentDir), "utf8").trim();
		return /^[0-9a-f]{64}$/.test(raw) ? raw : null;
	} catch {
		return null;
	}
}

async function health(): Promise<{ ok: boolean; child: { state: string; generation: number } } | null> {
	try {
		const res = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(2000) });
		if (!res.ok) return null;
		return (await res.json()) as any;
	} catch {
		return null;
	}
}

async function adminPost(pathname: string, body: unknown = {}): Promise<Response> {
	const token = readToken();
	if (!token) throw new Error(`no canvas token found at ${canvasTokenFile(cfg.agentDir)}; is workhub running?`);
	const res = await fetch(`${baseUrl}${pathname}`, {
		method: "POST",
		headers: { "X-Workhub-Token": token, "Content-Type": "application/json" },
		body: JSON.stringify(body),
		signal: AbortSignal.timeout(10_000),
	});
	if (!res.ok) throw new Error(`${pathname}: ${res.status} ${await res.text()}`);
	return res;
}

async function adminGet(pathname: string): Promise<Response> {
	const token = readToken();
	if (!token) throw new Error(`no canvas token found at ${canvasTokenFile(cfg.agentDir)}; is workhub running?`);
	const res = await fetch(`${baseUrl}${pathname}?t=${encodeURIComponent(token)}`, { signal: AbortSignal.timeout(5000) });
	if (!res.ok) throw new Error(`${pathname}: ${res.status} ${await res.text()}`);
	return res;
}

async function pollUntil(predicate: () => Promise<boolean>, timeoutMs: number, intervalMs = 500): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await predicate()) return true;
		await new Promise((r) => setTimeout(r, intervalMs));
	}
	return false;
}

async function cmdStart(args: string[]): Promise<number> {
	const existing = await health();
	if (existing) {
		console.log(`already running (state ${existing.child.state})`);
		return 0;
	}
	const foreground = args.includes("--foreground");
	const mainScript = path.join(cfg.repoDir, "src", "supervisor", "main.ts");
	const spawnArgs = args.filter((a) => a !== "--foreground");
	if (foreground) {
		const child = spawn(process.execPath, [mainScript, ...spawnArgs], { stdio: "inherit", windowsHide: true });
		return new Promise((resolve) => {
			child.on("exit", (code) => resolve(code ?? 1));
		});
	}
	const child = spawn(process.execPath, [mainScript, ...spawnArgs], {
		cwd: process.cwd(),
		stdio: "ignore",
		windowsHide: true,
		detached: true,
	});
	child.unref();
	const ready = await pollUntil(async () => (await health()) !== null, 30_000);
	if (!ready) {
		console.error("workhub did not come up within 30s; check the log file");
		return 1;
	}
	const token = readToken();
	console.log(`workhub started: ${baseUrl}/${token ? `?t=${token}` : ""}`);
	return 0;
}

async function cmdStop(args: string[]): Promise<number> {
	const existing = await health();
	if (!existing) {
		console.log("not running");
		return 3;
	}
	const force = args.includes("--force");
	try {
		await adminPost("/admin/stop", { force });
	} catch (err) {
		console.error(err instanceof Error ? err.message : String(err));
		return 1;
	}
	if (!force) console.log("waiting for the agent to go idle\u2026");
	const stopped = await pollUntil(async () => (await health()) === null, force ? 30_000 : 30 * 60_000);
	console.log(stopped ? "stopped" : "stop requested, but the supervisor is still responding");
	return stopped ? 0 : 1;
}

async function cmdRestart(args: string[]): Promise<number> {
	const existing = await health();
	if (!existing) {
		console.log("not running");
		return 3;
	}
	const force = args.includes("--force");
	const noWait = args.includes("--no-wait");
	let res: Response;
	try {
		res = await adminPost("/admin/restart", { force });
	} catch (err) {
		console.error(err instanceof Error ? err.message : String(err));
		return 1;
	}
	const data = (await res.json()) as { generation: number };
	if (noWait) {
		console.log("restart requested");
		return 0;
	}
	if (!force) console.log("waiting for the agent to go idle…");
	const done = await pollUntil(async () => {
		const h = await health();
		return h !== null && h.child.generation > data.generation && h.child.state === "running";
	}, 30 * 60_000);
	console.log(done ? "restarted" : "restart did not complete within 30 minutes");
	return done ? 0 : 1;
}

async function cmdUpgrade(): Promise<number> {
	const existing = await health();
	if (!existing) {
		console.log("not running");
		return 3;
	}
	try {
		await adminPost("/admin/upgrade");
	} catch (err) {
		console.error(err instanceof Error ? err.message : String(err));
		return 1;
	}
	console.log("upgrade started; check `workhub status` or `workhub logs -f`");
	return 0;
}

async function cmdStatus(): Promise<number> {
	const existing = await health();
	if (!existing) {
		console.log("not running");
		try {
			const lock = JSON.parse(fs.readFileSync(lockFile(cfg.agentDir), "utf8"));
			console.log(`stale lock file found: pid ${lock.pid}, port ${lock.port}, started ${lock.startedAt}`);
		} catch {
			// no lock file either
		}
		return 3;
	}
	let res: Response;
	try {
		res = await adminGet("/admin/status");
	} catch (err) {
		console.error(err instanceof Error ? err.message : String(err));
		return 1;
	}
	const data = (await res.json()) as any;
	const token = readToken();
	console.log(`state: ${data.child.state}`);
	console.log(`pid: ${data.child.pid ?? "-"}`);
	console.log(`generation: ${data.child.generation}  restarts: ${data.child.restarts}`);
	console.log(`last exit: ${data.child.lastExit ? JSON.stringify(data.child.lastExit) : "-"}`);
	console.log(`session: ${data.child.sessionFile ?? "-"}`);
	console.log(`url: ${baseUrl}/${token ? `?t=${token}` : ""}`);
	return 0;
}

async function cmdLogs(args: string[]): Promise<number> {
	const nFlagIdx = args.indexOf("-n");
	const n = nFlagIdx !== -1 ? Number(args[nFlagIdx + 1]) || 200 : 200;
	const follow = args.includes("-f");
	const file = logFile(cfg.agentDir);
	function readTail(): string {
		try {
			const content = fs.readFileSync(file, "utf8");
			const lines = content.split(/\r?\n/).filter((l) => l.length > 0);
			return lines.slice(Math.max(0, lines.length - n)).join("\n");
		} catch {
			return "";
		}
	}
	const initial = readTail();
	if (initial) console.log(initial);
	if (!follow) return 0;

	let lastSize = 0;
	try {
		lastSize = fs.statSync(file).size;
	} catch {
		// file not created yet
	}
	await new Promise<void>(() => {
		setInterval(() => {
			let stat: fs.Stats;
			try {
				stat = fs.statSync(file);
			} catch {
				return;
			}
			if (stat.size < lastSize) {
				// rotated: start again from the beginning
				lastSize = 0;
			}
			if (stat.size > lastSize) {
				const fd = fs.openSync(file, "r");
				const buf = Buffer.alloc(stat.size - lastSize);
				fs.readSync(fd, buf, 0, buf.length, lastSize);
				fs.closeSync(fd);
				process.stdout.write(buf.toString("utf8"));
				lastSize = stat.size;
			}
		}, 500);
	});
	return 0;
}

function printHelp(): void {
	console.log(`workhub <command> [options]

Commands:
  start [--port N] [--no-open] [--foreground]   start the supervisor
  stop [--force]                                stop the supervisor and host (idle-gated unless --force)
  restart [--force] [--no-wait]                 restart the host (idle-gated unless --force)
  upgrade                                        npm i, refresh the agent dir, then restart
  status                                        print supervisor/host status
  logs [-n 200] [-f]                            print (and optionally follow) the log file
  help                                           show this help
`);
}

async function run(): Promise<number> {
	const command = process.argv[2];
	const rest = process.argv.slice(3);
	switch (command) {
		case "start":
			return cmdStart(rest);
		case "stop":
			return cmdStop(rest);
		case "restart":
			return cmdRestart(rest);
		case "upgrade":
			return cmdUpgrade();
		case "status":
			return cmdStatus();
		case "logs":
			return cmdLogs(rest);
		case "help":
		case undefined:
		case "--help":
		case "-h":
			printHelp();
			return 0;
		default:
			console.error(`unknown command: ${command}`);
			printHelp();
			return 1;
	}
}

run()
	// exitCode, not process.exit(): exiting while fetch sockets close trips a libuv assert on Windows.
	.then((code) => {
		process.exitCode = code;
	})
	.catch((err) => {
		console.error(err instanceof Error ? err.stack ?? err.message : String(err));
		process.exitCode = 1;
	});
