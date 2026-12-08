// Run from the repo root: node src/supervisor/test/proxy.test.ts
// The supervisor's public-port gate and proxy in front of the real chat host server (stub
// session) and a stand-in canvas: one port for the board, the chat API and both SSE feeds.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "workhub-proxy-test-"));
// Before the server import: paths.ts resolves the agent dir (and the token handoff dir) at load.
process.env.PI_CODING_AGENT_DIR = tmp;
for (const name of ["WORKHUB_PUBLIC_PORT", "CANVAS_ORIGIN_PORT", "WORKHUB_CHAT_PORT", "PI_CANVAS_PORT"]) delete process.env[name];

const { startHostServer } = await import("../../server.ts");
const { EventBus } = await import("../../bus.ts");
const { proxyRequest, publicRequestAllowed } = await import("../proxy.ts");

let failures = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
	try {
		await fn();
		console.log(`PASS ${name}`);
	} catch (e) {
		failures++;
		console.log(`FAIL ${name}\n  ${(e as Error).message.split("\n").join("\n  ")}`);
	}
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function listen(server: http.Server): Promise<number> {
	return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));
}

interface Res {
	status: number;
	headers: http.IncomingHttpHeaders;
	body: string;
}

function request(port: number, method: string, urlPath: string, headers: Record<string, string> = {}, body?: string): Promise<Res> {
	return new Promise((resolve, reject) => {
		const req = http.request({ host: "127.0.0.1", port, method, path: urlPath, headers }, (res) => {
			const chunks: Buffer[] = [];
			res.on("data", (c: Buffer) => chunks.push(c));
			res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
		});
		req.on("error", reject);
		if (body !== undefined) req.write(body);
		req.end();
	});
}

/** An open SSE stream: everything received so far, and a wait for the next frame matching `re`. */
function openSse(port: number, urlPath: string, headers: Record<string, string>) {
	let text = "";
	let status = 0;
	let resHeaders: http.IncomingHttpHeaders = {};
	const waiters: Array<{ re: RegExp; resolve: () => void }> = [];
	const req = http.request({ host: "127.0.0.1", port, method: "GET", path: urlPath, headers });
	const opened = new Promise<void>((resolve, reject) => {
		req.on("response", (res) => {
			status = res.statusCode ?? 0;
			resHeaders = res.headers;
			res.setEncoding("utf8");
			res.on("data", (c: string) => {
				text += c;
				for (const w of [...waiters]) {
					if (w.re.test(text)) {
						waiters.splice(waiters.indexOf(w), 1);
						w.resolve();
					}
				}
			});
			resolve();
		});
		req.on("error", reject);
	});
	req.end();
	return {
		opened,
		get text() {
			return text;
		},
		get status() {
			return status;
		},
		get headers() {
			return resHeaders;
		},
		waitFor(re: RegExp, ms: number): Promise<void> {
			if (re.test(text)) return Promise.resolve();
			return new Promise((resolve, reject) => {
				const w = { re, resolve: () => (clearTimeout(timer), resolve()) };
				const timer = setTimeout(() => {
					waiters.splice(waiters.indexOf(w), 1);
					reject(new Error(`no ${re} within ${ms}ms; got: ${text.slice(-300)}`));
				}, ms);
				waiters.push(w);
			});
		},
		close() {
			req.destroy();
		},
	};
}

// ---------- the real chat host server over a stub session ----------
const prompts: string[] = [];
const session: any = {
	messages: [],
	model: undefined,
	thinkingLevel: undefined,
	isIdle: true,
	sessionFile: "",
	scopedModels: [],
	modelRuntime: { getAvailableSnapshot: () => [] },
	subscribe: () => () => {},
	getSteeringMessages: () => [],
	getFollowUpMessages: () => [],
	getActiveToolNames: () => [],
	supportsThinking: () => false,
	getAvailableThinkingLevels: () => [],
	prompt: (text: string) => {
		prompts.push(text);
		return Promise.resolve();
	},
};
const sessionHost: any = {
	session,
	runtime: {},
	uiContext: {},
	extensionNames: () => [],
	onSessionChanged: () => () => {},
	resolveUiResponse: () => false,
};
const bus = new EventBus();
const chat = await startHostServer({ sessionHost, bus, port: 0 });

// ---------- a stand-in canvas: echoes what reached it ----------
const canvasSeen: Array<{ url: string; host?: string; origin?: string }> = [];
const canvas = http.createServer((req, res) => {
	canvasSeen.push({ url: req.url ?? "", host: req.headers.host, origin: req.headers.origin });
	res.writeHead(200, { "Content-Type": "application/json" });
	res.end(JSON.stringify({ canvas: true, url: req.url }));
});
const canvasPort = await listen(canvas);

// ---------- the supervisor's public port: the Host/Origin gate, then the proxy ----------
let publicPort = 0;
const child: any = { status: () => ({ state: "running" }) };
const front = http.createServer((req, res) => {
	if (!publicRequestAllowed(req, [`127.0.0.1:${publicPort}`, `localhost:${publicPort}`], [`http://127.0.0.1:${publicPort}`, `http://localhost:${publicPort}`])) {
		res.writeHead(403, { "Content-Type": "application/json" });
		return void res.end(JSON.stringify({ ok: false, error: "forbidden" }));
	}
	proxyRequest(req, res, { canvasPort, chatPort: chat.port, child });
});
publicPort = await listen(front);

const host = `127.0.0.1:${publicPort}`;
const origin = `http://127.0.0.1:${publicPort}`;
const token = chat.token;

try {
	await check("chat page loads through the public port at /chat/ with its token, assets resolve under /chat/", async () => {
		const page = await request(publicPort, "GET", `/chat/?t=${token}`, { Host: host });
		assert.equal(page.status, 200);
		assert.ok(page.body.includes(`content="${token}"`), "token injected into the page");
		assert.ok(page.body.includes('href="chat.css"') && page.body.includes('src="app.js"'), "relative asset URLs");
		const js = await request(publicPort, "GET", "/chat/chat.js", { Host: host });
		assert.equal(js.status, 200);
		assert.ok(String(js.headers["content-type"]).includes("javascript"));
	});

	await check("/chat redirects to /chat/ keeping the query", async () => {
		const r = await request(publicPort, "GET", `/chat?t=${token}`, { Host: host });
		assert.equal(r.status, 308);
		assert.equal(r.headers.location, `/chat/?t=${token}`);
	});

	await check("everything outside /chat/ goes to the canvas, presented as same-origin to it", async () => {
		canvasSeen.length = 0;
		const r = await request(publicPort, "POST", "/api/action", { Host: host, Origin: origin, "Content-Type": "application/json" }, "{}");
		assert.equal(r.status, 200);
		assert.equal(JSON.parse(r.body).canvas, true);
		assert.deepEqual(canvasSeen[0], { url: "/api/action", host: `127.0.0.1:${canvasPort}`, origin: `http://127.0.0.1:${canvasPort}` });
		const chatLookalike = await request(publicPort, "GET", "/chatty", { Host: host });
		assert.equal(JSON.parse(chatLookalike.body).canvas, true);
	});

	await check("POST to the chat API needs the X-Canvas-Host-Token header through the proxy (query token is not enough)", async () => {
		const body = JSON.stringify({ text: "hello" });
		const base = { Host: host, Origin: origin, "Content-Type": "application/json" };
		assert.equal((await request(publicPort, "POST", "/chat/api/prompt", base, body)).status, 401);
		assert.equal((await request(publicPort, "POST", `/chat/api/prompt?t=${token}`, base, body)).status, 401);
		assert.equal((await request(publicPort, "POST", "/chat/api/prompt", { ...base, "X-Canvas-Host-Token": "0".repeat(64) }, body)).status, 401);
		assert.equal(prompts.length, 0);
		const ok = await request(publicPort, "POST", "/chat/api/prompt", { ...base, "X-Canvas-Host-Token": token }, body);
		assert.equal(ok.status, 202, ok.body);
		assert.deepEqual(prompts, ["hello"]);
	});

	await check("a POST with no Origin is still refused by the chat host (the proxy does not invent one)", async () => {
		const r = await request(publicPort, "POST", "/chat/api/prompt", { Host: host, "X-Canvas-Host-Token": token, "Content-Type": "application/json" }, JSON.stringify({ text: "x" }));
		assert.equal(r.status, 403);
	});

	await check("foreign Origin or Host is rejected at the public port, even with a valid token", async () => {
		const body = JSON.stringify({ text: "nope" });
		const h = { "X-Canvas-Host-Token": token, "Content-Type": "application/json" };
		for (const bad of ["http://evil.example", `http://127.0.0.1:${chat.port}`, `http://127.0.0.1:${canvasPort}`, "null"]) {
			const r = await request(publicPort, "POST", "/chat/api/prompt", { ...h, Host: host, Origin: bad }, body);
			assert.equal(r.status, 403, `Origin ${bad}`);
		}
		for (const badHost of ["evil.example", `evil.example:${publicPort}`, `127.0.0.1:${chat.port}`]) {
			const r = await request(publicPort, "GET", `/chat/api/transcript?t=${token}`, { Host: badHost });
			assert.equal(r.status, 403, `Host ${badHost}`);
		}
		assert.equal(prompts.includes("nope"), false);
		const tunnel = await request(publicPort, "GET", `/chat/api/transcript?t=${token}`, { Host: `localhost:${publicPort}` });
		assert.equal(tunnel.status, 200, "localhost:<public port> is accepted");
	});

	await check("a request target that is not a plain path is refused", async () => {
		assert.equal((await request(publicPort, "GET", "//evil.example/chat/", { Host: host })).status, 400);
		assert.equal((await request(publicPort, "GET", "/\\evil.example/chat/", { Host: host })).status, 400);
	});

	await check("chat SSE streams through the proxy unbuffered, survives an idle gap, and closes upstream when the browser leaves", async () => {
		const watcher = openSse(publicPort, `/chat/api/events?t=${token}`, { Host: host });
		await watcher.opened;
		assert.equal(watcher.status, 200);
		assert.ok(String(watcher.headers["content-type"]).startsWith("text/event-stream"));
		assert.equal(watcher.headers["content-length"], undefined);
		await watcher.waitFor(/event: init\n/, 2000);

		// Idle past the 5 s socket timeout of Node's default keep-alive agent, then a live frame.
		await sleep(6000);
		bus.emit("probe", { n: 1 });
		await watcher.waitFor(/event: probe\ndata: \{"n":1\}\n\n/, 500);

		// A pop-out's stream: its close must reach the chat host, which then broadcasts popout_state false.
		const popout = openSse(publicPort, `/chat/api/events?popout=1&t=${token}`, { Host: host });
		await popout.opened;
		await watcher.waitFor(/event: popout_state\ndata: \{"open":true\}/, 2000);
		popout.close();
		await watcher.waitFor(/event: popout_state\ndata: \{"open":false\}/, 2000);
		watcher.close();
	});

	await check("chat SSE needs the token through the proxy too", async () => {
		const r = await request(publicPort, "GET", "/chat/api/events", { Host: host });
		assert.equal(r.status, 401);
	});

	await check("host down: chat routes answer 502, not a hang", async () => {
		child.status = () => ({ state: "backoff" });
		try {
			const r = await request(publicPort, "GET", `/chat/api/transcript?t=${token}`, { Host: host });
			assert.equal(r.status, 502);
		} finally {
			child.status = () => ({ state: "running" });
		}
	});
} finally {
	front.close();
	front.closeAllConnections();
	canvas.close();
	await chat.close();
	fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures > 0) {
	console.log(`\n${failures} FAILED`);
	process.exit(1);
}
console.log("\nALL PASS");
