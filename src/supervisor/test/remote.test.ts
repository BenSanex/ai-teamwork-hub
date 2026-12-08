// Run from the repo root: node src/supervisor/test/remote.test.ts
// The remote HTTPS listener (sign-in, sessions, admin gating) and the loopback listener, both
// built with createFrontHandler over the real chat host server (stub session) and a stand-in canvas.
// fixtures/test-key.pem is a throwaway key for 127.0.0.2, used by these tests only.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import * as tls from "node:tls";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "workhub-remote-test-"));
// Before the server import: paths.ts resolves the agent dir (and the token handoff dir) at load.
process.env.PI_CODING_AGENT_DIR = tmp;
for (const name of ["WORKHUB_PUBLIC_PORT", "CANVAS_ORIGIN_PORT", "WORKHUB_CHAT_PORT", "PI_CANVAS_PORT"]) delete process.env[name];

const { startHostServer } = await import("../../server.ts");
const { EventBus } = await import("../../bus.ts");
const { createFrontHandler } = await import("../front.ts");
const { SessionStore, LoginRateLimiter, loadOrCreateSecret, secretMatches, SESSION_COOKIE } = await import("../auth.ts");
const { loadRemoteConfig } = await import("../config.ts");

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..", "..");
const certFile = path.join(here, "fixtures", "test-cert.pem");
const keyFile = path.join(here, "fixtures", "test-key.pem");
const ca = fs.readFileSync(certFile);

// A Host header naming something else must not change which name the certificate is verified for.
const checkServerIdentity = (_host: string, cert: tls.PeerCertificate) => tls.checkServerIdentity("127.0.0.2", cert);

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

interface Res {
	status: number;
	headers: http.IncomingHttpHeaders;
	body: string;
}

function collect(res: http.IncomingMessage, resolve: (r: Res) => void): void {
	const chunks: Buffer[] = [];
	res.on("data", (c: Buffer) => chunks.push(c));
	res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
}

function rreq(port: number, method: string, urlPath: string, headers: Record<string, string> = {}, body?: string): Promise<Res> {
	return new Promise((resolve, reject) => {
		const req = https.request({ host: "127.0.0.2", port, method, path: urlPath, headers: { Host: `127.0.0.2:${port}`, ...headers }, ca, checkServerIdentity }, (res) => collect(res, resolve));
		req.on("error", reject);
		if (body !== undefined) req.write(body);
		req.end();
	});
}

function lreq(port: number, method: string, urlPath: string, headers: Record<string, string> = {}, body?: string): Promise<Res> {
	return new Promise((resolve, reject) => {
		const req = http.request({ host: "127.0.0.1", port, method, path: urlPath, headers }, (res) => collect(res, resolve));
		req.on("error", reject);
		if (body !== undefined) req.write(body);
		req.end();
	});
}

function openRemoteSse(port: number, urlPath: string, headers: Record<string, string>) {
	let text = "";
	let status = 0;
	const req = https.request({ host: "127.0.0.2", port, method: "GET", path: urlPath, headers: { Host: `127.0.0.2:${port}`, ...headers }, ca });
	const opened = new Promise<void>((resolve, reject) => {
		req.on("response", (res) => {
			status = res.statusCode ?? 0;
			res.setEncoding("utf8");
			res.on("data", (c: string) => (text += c));
			resolve();
		});
		req.on("error", reject);
	});
	req.end();
	return {
		opened,
		get status() {
			return status;
		},
		async waitFor(re: RegExp, ms: number): Promise<void> {
			const deadline = Date.now() + ms;
			while (!re.test(text)) {
				if (Date.now() > deadline) throw new Error(`no ${re} within ${ms}ms; got: ${text.slice(-300)}`);
				await new Promise((r) => setTimeout(r, 25));
			}
		},
		close: () => req.destroy(),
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
const token = chat.token;

// ---------- a stand-in canvas ----------
const canvasSeen: Array<{ url: string; cookie?: string }> = [];
const canvas = http.createServer((req, res) => {
	canvasSeen.push({ url: req.url ?? "", cookie: req.headers.cookie });
	res.writeHead(200, { "Content-Type": "application/json" });
	res.end(JSON.stringify({ canvas: true, url: req.url }));
});
const canvasPort = await new Promise<number>((resolve) => canvas.listen(0, "127.0.0.1", () => resolve((canvas.address() as net.AddressInfo).port)));

// ---------- the two front listeners, wired as main.ts does ----------
const adminCalls = { restart: [] as boolean[], stop: [] as boolean[], upgrade: 0 };
const admin = {
	status: () => ({ ok: true }),
	logs: () => ["log line"],
	restart: (force: boolean) => (adminCalls.restart.push(force), 1),
	stop: async (force: boolean) => void adminCalls.stop.push(force),
	upgrade: () => (adminCalls.upgrade++, true),
};
const child: any = { status: () => ({ state: "running", pid: 1, generation: 1, restarts: 0 }) };
const adminToken = "t".repeat(43);
const secret = loadOrCreateSecret(path.join(tmp, "access-secret"));

function listen(server: http.Server, host: string, port = 0): Promise<number> {
	return new Promise((resolve) => server.listen(port, host, () => resolve((server.address() as net.AddressInfo).port)));
}

async function startRemote(sessions: InstanceType<typeof SessionStore>, limiter: InstanceType<typeof LoginRateLimiter>) {
	// The port is only known after listen() and the handler's allow-lists need it: bind the handler late.
	let handler: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void> = async () => {};
	const server = https.createServer({ cert: fs.readFileSync(certFile), key: fs.readFileSync(keyFile), minVersion: "TLSv1.2" }, (req, res) => void handler(req, res));
	const port = await listen(server, "127.0.0.2");
	const hosts = [`127.0.0.2:${port}`, `agent-box:${port}`];
	handler = createFrontHandler({
		kind: "remote",
		allowedHosts: hosts,
		allowedOrigins: hosts.map((h) => `https://${h}`),
		publicPort: port,
		canvasPort,
		chatPort: chat.port,
		child,
		admin,
		auth: { secret, sessions, limiter },
		adminToken,
		log: () => {},
	});
	return { server, port };
}

const remote = await startRemote(new SessionStore(path.join(tmp, "sessions.json"), secret), new LoginRateLimiter());
const P = remote.port;
const loopbackHosts = [`127.0.0.1:${P}`, `localhost:${P}`];
const loopback = http.createServer(
	createFrontHandler({
		kind: "loopback",
		allowedHosts: loopbackHosts,
		allowedOrigins: loopbackHosts.map((h) => `http://${h}`),
		publicPort: P,
		canvasPort,
		chatPort: chat.port,
		child,
		admin,
		adminToken,
		log: () => {},
	}),
);
await listen(loopback, "127.0.0.1", P);

const rOrigin = `https://127.0.0.2:${P}`;
const form = (password: string) => `username=user&password=${encodeURIComponent(password)}`;
const formHeaders = { Origin: rOrigin, "Content-Type": "application/x-www-form-urlencoded" };

async function signIn(): Promise<string> {
	const r = await rreq(P, "POST", "/__workhub/login", formHeaders, form(secret));
	assert.equal(r.status, 303, r.body);
	return String(r.headers["set-cookie"]).split(";")[0];
}

try {
	await check("no cookie: HTML requests get the login form, everything else 401 JSON, nothing reaches the upstreams", async () => {
		canvasSeen.length = 0;
		const page = await rreq(P, "GET", "/", { Accept: "text/html" });
		assert.equal(page.status, 401);
		assert.ok(page.body.includes('autocomplete="current-password"') && page.body.includes('value="user"'));
		assert.ok(!page.body.includes("<script"));
		const api = await rreq(P, "GET", "/api/state");
		assert.equal(api.status, 401);
		assert.deepEqual(JSON.parse(api.body), { ok: false, error: "sign in required" });
		for (const p of ["/health", "/admin", "/__workhub/inject.js", "/admin/status", `/chat/api/transcript?t=${token}`]) {
			assert.equal((await rreq(P, "GET", p)).status, 401, p);
		}
		const sse = openRemoteSse(P, `/chat/api/events?t=${token}`, {});
		await sse.opened;
		assert.equal(sse.status, 401);
		sse.close();
		assert.equal(canvasSeen.length, 0);
	});

	await check("sign-in needs an allowed Origin, rejects a wrong key, and a right key sets a hardened session cookie", async () => {
		const noOrigin = await rreq(P, "POST", "/__workhub/login", { "Content-Type": "application/x-www-form-urlencoded" }, form(secret));
		assert.equal(noOrigin.status, 403);
		const foreign = await rreq(P, "POST", "/__workhub/login", { ...formHeaders, Origin: "https://evil.example" }, form(secret));
		assert.equal(foreign.status, 403);
		const wrong = await rreq(P, "POST", "/__workhub/login", formHeaders, form("nope"));
		assert.equal(wrong.status, 401);
		assert.equal(wrong.headers["set-cookie"], undefined);
		assert.ok(wrong.body.includes("Wrong access key"));
		const ok = await rreq(P, "POST", "/__workhub/login", formHeaders, form(secret));
		assert.equal(ok.status, 303);
		assert.equal(ok.headers.location, "/");
		const set = String(ok.headers["set-cookie"]);
		for (const part of [SESSION_COOKIE, "HttpOnly", "Secure", "SameSite=Strict", "Path=/"]) assert.ok(set.includes(part), `${part} in ${set}`);
	});

	await check("an oversized sign-in body is refused", async () => {
		const r = await rreq(P, "POST", "/__workhub/login", formHeaders, "password=" + "a".repeat(5000)).catch((e: Error) => e);
		// The server may drop the socket after the 413; either way the body was not accepted.
		assert.ok(r instanceof Error || r.status === 413);
	});

	await check("with the cookie: canvas and chat work through the remote listener and the session never reaches them", async () => {
		const cookie = await signIn();
		canvasSeen.length = 0;
		const page = await rreq(P, "GET", "/", { Cookie: cookie });
		assert.equal(page.status, 200);
		assert.equal(canvasSeen[0].cookie, undefined, "a session-only Cookie header is dropped");
		await rreq(P, "GET", "/x", { Cookie: `${cookie}; theme=dark` });
		assert.equal(canvasSeen[1].cookie, "theme=dark");

		const sse = openRemoteSse(P, `/chat/api/events?t=${token}`, { Cookie: cookie });
		await sse.opened;
		assert.equal(sse.status, 200);
		await sse.waitFor(/event: init\n/, 3000);
		sse.close();

		const r = await rreq(P, "POST", "/chat/api/prompt", { Cookie: cookie, Origin: rOrigin, "X-Canvas-Host-Token": token, "Content-Type": "application/json" }, JSON.stringify({ text: "hi" }));
		assert.equal(r.status, 202, r.body);
		assert.deepEqual(prompts, ["hi"]);
	});

	await check("Sign out appears only on the remote injected script and admin page", async () => {
		const cookie = await signIn();
		const rj = await rreq(P, "GET", "/__workhub/inject.js", { Cookie: cookie });
		assert.ok(rj.body.includes("/__workhub/logout"));
		const lj = await lreq(P, "GET", "/__workhub/inject.js", { Host: `127.0.0.1:${P}` });
		assert.ok(!lj.body.includes("/__workhub/logout"));
		const rp = await rreq(P, "GET", "/admin", { Cookie: cookie });
		assert.ok(rp.body.includes('action="/__workhub/logout"'));
		assert.ok(String(rp.headers["content-security-policy"]).includes("form-action 'self'"));
		const lp = await lreq(P, "GET", "/admin", { Host: `127.0.0.1:${P}` });
		assert.ok(!lp.body.includes("/__workhub/logout"));
		assert.ok(String(lp.headers["content-security-policy"]).includes("form-action 'none'"));
	});

	await check("a forged cookie is refused", async () => {
		assert.equal((await rreq(P, "GET", "/api/state", { Cookie: `${SESSION_COOKIE}=${"A".repeat(43)}` })).status, 401);
	});

	await check("login rate limit: the attempt after the allowed failures is 429 with Retry-After, even with the right key", async () => {
		const limited = await startRemote(new SessionStore(path.join(tmp, "sessions-limited.json"), secret), new LoginRateLimiter({ maxPerIp: 3 }));
		try {
			const lo = { ...formHeaders, Origin: `https://127.0.0.2:${limited.port}` };
			for (let i = 0; i < 3; i++) assert.equal((await rreq(limited.port, "POST", "/__workhub/login", lo, form("bad"))).status, 401);
			const r = await rreq(limited.port, "POST", "/__workhub/login", lo, form(secret));
			assert.equal(r.status, 429);
			assert.ok(Number(r.headers["retry-after"]) > 0);
			assert.equal(r.headers["set-cookie"], undefined);
		} finally {
			limited.server.close();
			limited.server.closeAllConnections();
		}
	});

	await check("logout needs an allowed Origin, revokes the session and clears the cookie", async () => {
		const cookie = await signIn();
		assert.equal((await rreq(P, "POST", "/__workhub/logout", { Cookie: cookie })).status, 403);
		const out = await rreq(P, "POST", "/__workhub/logout", { Cookie: cookie, Origin: rOrigin });
		assert.equal(out.status, 303);
		assert.equal(out.headers.location, "/__workhub/login");
		const set = String(out.headers["set-cookie"]);
		assert.ok(set.startsWith(`${SESSION_COOKIE}=`) && set.includes("Max-Age=0"));
		assert.equal((await rreq(P, "GET", "/api/state", { Cookie: cookie })).status, 401);
	});

	await check("sessions survive a supervisor restart and only hashes are stored", () => {
		const file = path.join(tmp, "sessions-restart.json");
		const tok = new SessionStore(file, secret).create();
		assert.ok(new SessionStore(file, secret).validate(tok));
		assert.equal(new SessionStore(file, secret).validate("other"), false);
		assert.ok(!fs.readFileSync(file, "utf8").includes(tok));
	});

	await check("rotating the access secret signs every session out", () => {
		const file = path.join(tmp, "sessions-rotate.json");
		const tok = new SessionStore(file, "a".repeat(40)).create();
		assert.ok(new SessionStore(file, "a".repeat(40)).validate(tok));
		assert.equal(new SessionStore(file, "b".repeat(40)).validate(tok), false);
	});

	await check("path tricks and odd methods without a cookie get 401 and never reach the canvas", async () => {
		canvasSeen.length = 0;
		const cases: Array<[string, string]> = [
			["GET", "/__workhub/login/../../api/state"],
			["GET", "/__workhub/%2e%2e/api/state"],
			["GET", "/%2e%2e/api/state"],
			["POST", "/__WORKHUB/login"],
			["HEAD", "/"],
			["OPTIONS", "/"],
			["GET", "/admin/../api/state"],
			["GET", "/api/state%20"],
			["GET", "//api/state"],
			["GET", "/api/state/."],
			["GET", "/%2fapi/state"],
		];
		for (const [method, p] of cases) assert.equal((await rreq(P, method, p)).status, 401, `${method} ${p}`);
		assert.equal(canvasSeen.length, 0);
	});

	await check("remote admin actions need a session and an allowed Origin; the admin token is ignored there", async () => {
		const cookie = await signIn();
		adminCalls.restart.length = 0;
		assert.equal((await rreq(P, "POST", "/admin/restart", { Cookie: cookie }, "{}")).status, 403);
		assert.equal(adminCalls.restart.length, 0);
		const ok = await rreq(P, "POST", "/admin/restart", { Cookie: cookie, Origin: rOrigin, "Content-Type": "application/json" }, JSON.stringify({ force: true }));
		assert.equal(ok.status, 202);
		assert.deepEqual(adminCalls.restart, [true]);
		assert.equal((await rreq(P, "POST", "/admin/restart", { Origin: rOrigin }, "{}")).status, 401);
		assert.equal((await rreq(P, "POST", "/admin/restart", { "X-Workhub-Admin-Token": adminToken }, "{}")).status, 401);
		assert.equal((await rreq(P, "POST", "/admin/restart", { Cookie: cookie, "X-Workhub-Admin-Token": adminToken }, "{}")).status, 403);
	});

	await check("loopback admin actions need the loopback Origin or the admin token; no sign-in there", async () => {
		const host = { Host: `127.0.0.1:${P}` };
		adminCalls.restart.length = 0;
		assert.equal((await lreq(P, "POST", "/admin/restart", host, "{}")).status, 403);
		assert.equal((await lreq(P, "POST", "/admin/restart", { ...host, "X-Workhub-Admin-Token": "wrong" }, "{}")).status, 403);
		assert.equal((await lreq(P, "POST", "/admin/restart", { ...host, Origin: `http://127.0.0.1:${P}` }, "{}")).status, 202);
		assert.equal((await lreq(P, "POST", "/admin/restart", { ...host, "X-Workhub-Admin-Token": adminToken }, "{}")).status, 202);
		assert.equal(adminCalls.restart.length, 2);
		assert.equal((await lreq(P, "POST", "/admin/upgrade", host)).status, 403);
		assert.equal((await lreq(P, "GET", "/health", host)).status, 200);
	});

	await check("remote Host gate: 127.0.0.1:<port> is refused, a configured host name is accepted", async () => {
		const cookie = await signIn();
		assert.equal((await rreq(P, "GET", "/api/state", { Cookie: cookie, Host: `127.0.0.1:${P}` })).status, 403);
		assert.equal((await rreq(P, "GET", "/api/state", { Cookie: cookie, Host: `evil.example:${P}` })).status, 403);
		assert.equal((await rreq(P, "GET", "/api/state", { Cookie: cookie, Host: `agent-box:${P}` })).status, 200);
	});

	await check("plain HTTP to the remote port is not served", async () => {
		const outcome = await new Promise<string>((resolve) => {
			const req = http.request({ host: "127.0.0.2", port: P, path: "/health", timeout: 3000 }, () => resolve("response"));
			req.on("error", () => resolve("error"));
			req.on("timeout", () => (req.destroy(), resolve("error")));
			req.end();
		});
		assert.equal(outcome, "error");
	});

	await check("loadRemoteConfig: local mode for unset or 127.0.0.1, refuses bad remote config", () => {
		const load = (env: Record<string, string>) => loadRemoteConfig(env, 7788, tmp);
		assert.equal(load({}), null);
		assert.equal(load({ WORKHUB_BIND: "" }), null);
		assert.equal(load({ WORKHUB_BIND: "127.0.0.1" }), null);
		assert.throws(() => load({ WORKHUB_BIND: "192.0.2.10" }), /WORKHUB_TLS_CERT and WORKHUB_TLS_KEY/);
		assert.throws(() => load({ WORKHUB_BIND: "192.0.2.10", WORKHUB_TLS_CERT: certFile }), /WORKHUB_TLS_KEY/);
		assert.throws(() => load({ WORKHUB_BIND: "192.0.2.10", WORKHUB_TLS_CERT: path.join(tmp, "missing.pem"), WORKHUB_TLS_KEY: keyFile }), /does not exist/);
		for (const bind of ["0.0.0.0", "::", "example.com", "192.0.2.1,192.0.2.2"]) {
			assert.throws(() => load({ WORKHUB_BIND: bind, WORKHUB_TLS_CERT: certFile, WORKHUB_TLS_KEY: keyFile }), /refusing to start/, bind);
		}
		assert.throws(() => load({ WORKHUB_BIND: "127.0.0.2", WORKHUB_TLS_CERT: certFile, WORKHUB_TLS_KEY: keyFile, WORKHUB_PUBLIC_HOSTNAMES: "ok,bad host" }), /host name/);
		const cfg = load({ WORKHUB_BIND: "127.0.0.2", WORKHUB_TLS_CERT: certFile, WORKHUB_TLS_KEY: keyFile, WORKHUB_PUBLIC_HOSTNAMES: " agent-box , box.lan" });
		assert.deepEqual(cfg?.hostnames, ["agent-box", "box.lan"]);
	});

	await check("main.ts refuses to start on a bad remote config, starts nothing and leaves no lock", async () => {
		const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "workhub-remote-main-"));
		const port = await new Promise<number>((resolve) => {
			const s = net.createServer();
			s.listen(0, "127.0.0.1", () => {
				const p = (s.address() as net.AddressInfo).port;
				s.close(() => resolve(p));
			});
		});
		const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir, WORKHUB_PORT: String(port), WORKHUB_BIND: "192.0.2.10" };
		delete env.WORKHUB_TLS_CERT;
		delete env.WORKHUB_TLS_KEY;
		const proc = spawn(process.execPath, ["src/supervisor/main.ts", "--no-open"], { cwd: repoRoot, env, stdio: ["ignore", "pipe", "pipe"] });
		let stderr = "";
		proc.stderr.on("data", (d: Buffer) => (stderr += d.toString("utf8")));
		const code = await new Promise<number | null>((resolve) => {
			const timer = setTimeout(() => (proc.kill(), resolve(null)), 10_000);
			proc.on("exit", (c) => (clearTimeout(timer), resolve(c)));
		});
		try {
			assert.ok(code !== null && code !== 0, `exit code ${code}`);
			assert.match(stderr, /refusing to start: WORKHUB_BIND=192\.0\.2\.10 needs WORKHUB_TLS_CERT and WORKHUB_TLS_KEY/);
			assert.equal(fs.existsSync(path.join(agentDir, "workhub", "supervisor.lock")), false);
		} finally {
			fs.rmSync(agentDir, { recursive: true, force: true });
		}
	});

	await check("access secret: created long enough, stable on reload, compared in constant time", () => {
		const file = path.join(tmp, "secret-fresh");
		const created = loadOrCreateSecret(file);
		assert.ok(created.length >= 43);
		assert.equal(loadOrCreateSecret(file), created);
		assert.ok(secretMatches(created, created));
		assert.equal(secretMatches("short", created), false);
		assert.equal(secretMatches(created + "x", created), false);
		fs.writeFileSync(path.join(tmp, "secret-short"), "tooshort");
		assert.throws(() => loadOrCreateSecret(path.join(tmp, "secret-short")), /shorter than/);
	});
} finally {
	remote.server.close();
	remote.server.closeAllConnections();
	loopback.close();
	loopback.closeAllConnections();
	canvas.close();
	await chat.close();
	fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures > 0) {
	console.log(`\n${failures} FAILED`);
	process.exit(1);
}
console.log("\nALL PASS");
