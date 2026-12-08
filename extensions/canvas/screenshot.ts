// Headless Chrome/Edge screenshot over the DevTools protocol, Node built-ins only.
// Each capture uses a fresh temp profile and always reaps the whole browser tree afterwards.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const MAX_PNG_BYTES = 10 * 1024 * 1024;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function findBrowser(): string {
	const roots = [process.env["ProgramFiles"], process.env["ProgramFiles(x86)"], process.env["LocalAppData"]].filter(Boolean) as string[];
	const rels = ["Google\\Chrome\\Application\\chrome.exe", "Microsoft\\Edge\\Application\\msedge.exe"];
	for (const rel of rels) for (const root of roots) if (fs.existsSync(path.join(root, rel))) return path.join(root, rel);
	throw new Error("no Chrome or Edge found in Program Files, Program Files (x86) or LocalAppData");
}

function runCapped(cmd: string, args: string[], capMs: number): Promise<void> {
	return new Promise((resolve) => {
		const p = spawn(cmd, args, { windowsHide: true, stdio: "ignore" });
		const t = setTimeout(() => {
			p.kill();
			resolve();
		}, capMs);
		p.on("error", () => (clearTimeout(t), resolve()));
		p.on("exit", () => (clearTimeout(t), resolve()));
	});
}

async function killTree(pid: number | undefined, profile: string): Promise<void> {
	if (process.platform !== "win32") {
		try {
			if (pid) process.kill(-pid, "SIGKILL");
		} catch {
			try {
				if (pid) process.kill(pid, "SIGKILL");
			} catch {}
		}
		return;
	}
	if (pid) await runCapped("taskkill", ["/T", "/F", "/PID", String(pid)], 5000);
	// taskkill by launcher pid can miss the sandboxed network-service process, which then keeps
	// sockets alive; matching the command line on our own temp profile dir reaps everything.
	const needle = profile.replace(/'/g, "''");
	// Two passes: a utility process can still be spawning while the first pass runs.
	const ps =
		"1..2 | ForEach-Object { Get-CimInstance Win32_Process | Where-Object { ($_.Name -eq 'chrome.exe' -or $_.Name -eq 'msedge.exe') -and $_.CommandLine -like ('*' + '" +
		needle +
		"' + '*') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; Start-Sleep -Milliseconds 400 }";
	await runCapped("powershell.exe", ["-NoProfile", "-Command", ps], 10000);
}

async function capture(opts: { url: string; width: number; height: number; waitMs: number }, profile: string, setPid: (pid: number | undefined) => void, setWs: (ws: WebSocket) => void, aborted: () => boolean): Promise<Buffer> {
	const child = spawn(
		findBrowser(),
		[
			"--headless=new",
			"--remote-debugging-address=127.0.0.1",
			"--remote-debugging-port=0",
			`--user-data-dir=${profile}`,
			"--no-first-run",
			"--no-default-browser-check",
			"--disable-extensions",
			"--hide-scrollbars",
			`--window-size=${opts.width},${opts.height}`,
			"about:blank",
		],
		{ windowsHide: true, stdio: "ignore" },
	);
	setPid(child.pid);
	let spawnError: Error | undefined;
	child.on("error", (e) => (spawnError = e));

	let port = 0;
	while (!port) {
		if (spawnError) throw spawnError;
		if (aborted()) throw new Error("aborted");
		try {
			port = Number(fs.readFileSync(path.join(profile, "DevToolsActivePort"), "utf8").split(/\r?\n/)[0]) || 0;
		} catch {}
		if (!port) await sleep(100);
	}
	let wsUrl = "";
	while (!wsUrl) {
		if (aborted()) throw new Error("aborted");
		try {
			const list = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as { type: string; webSocketDebuggerUrl?: string }[];
			wsUrl = list.find((t) => t.type === "page")?.webSocketDebuggerUrl ?? "";
		} catch {}
		if (!wsUrl) await sleep(100);
	}

	const ws = new WebSocket(wsUrl);
	setWs(ws);
	await new Promise<void>((resolve, reject) => {
		ws.onopen = () => resolve();
		ws.onerror = () => reject(new Error("devtools websocket failed to connect"));
	});
	let nextId = 0;
	const pending = new Map<number, { resolve: (r: any) => void; reject: (e: Error) => void }>();
	let onLoad: (() => void) | undefined;
	ws.onmessage = (ev) => {
		const msg = JSON.parse(String(ev.data));
		if (msg.method === "Page.loadEventFired") onLoad?.();
		const p = pending.get(msg.id);
		if (!p) return;
		pending.delete(msg.id);
		if (msg.error) p.reject(new Error(`${msg.error.message ?? "CDP error"} (${msg.error.code})`));
		else p.resolve(msg.result);
	};
	ws.onclose = () => {
		for (const p of pending.values()) p.reject(new Error("devtools websocket closed"));
		pending.clear();
	};
	const call = (method: string, params: object = {}) =>
		new Promise<any>((resolve, reject) => {
			const id = ++nextId;
			pending.set(id, { resolve, reject });
			ws.send(JSON.stringify({ id, method, params }));
		});

	await call("Emulation.setDeviceMetricsOverride", { width: opts.width, height: opts.height, deviceScaleFactor: 1, mobile: false });
	await call("Page.enable");
	// Pages holding an EventSource open still fire load; cap the wait anyway.
	const loaded = new Promise<void>((r) => {
		onLoad = r;
		setTimeout(r, 10000);
	});
	await call("Page.navigate", { url: opts.url });
	await loaded;
	await sleep(opts.waitMs);
	const shot = await call("Page.captureScreenshot", { format: "png" });
	const png = Buffer.from(shot.data, "base64");
	if (png.length > MAX_PNG_BYTES) throw new Error(`screenshot is ${png.length} bytes, over the ${MAX_PNG_BYTES} byte cap`);
	return png;
}

export async function captureScreenshot(opts: { url: string; width?: number; height?: number; waitMs?: number; timeoutMs?: number }): Promise<Buffer> {
	let u: URL;
	try {
		u = new URL(opts.url);
	} catch {
		throw new Error(`invalid url: ${opts.url}`);
	}
	if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("only http: and https: urls can be captured");
	const width = opts.width ?? 1280;
	const height = opts.height ?? 800;
	const waitMs = opts.waitMs ?? 500;
	const timeoutMs = Math.min(120000, Math.max(5000, opts.timeoutMs ?? 45000));

	const profile = fs.mkdtempSync(path.join(os.tmpdir(), "workhub-shot-"));
	let pid: number | undefined;
	let ws: WebSocket | undefined;
	let timer: NodeJS.Timeout | undefined;
	let finished = false; // stops the capture's polling loops once we're past the timeout
	try {
		const timeout = new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(new Error(`screenshot timed out after ${timeoutMs} ms`)), timeoutMs);
		});
		const work = capture({ url: u.href, width, height, waitMs }, profile, (p) => (pid = p), (w) => (ws = w), () => finished);
		work.catch(() => {}); // a late failure after the timeout already won must not go unhandled
		return await Promise.race([work, timeout]);
	} finally {
		finished = true;
		clearTimeout(timer);
		try {
			ws?.close();
		} catch {}
		await killTree(pid, profile);
		try {
			fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
		} catch {}
	}
}
