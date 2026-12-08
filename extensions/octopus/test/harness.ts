// Run from the extension dir: node test/harness.ts
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Hub, MAX_OUTPUT_BYTES, PAIR_CODE_TTL_MS, checkBind, formatResult } from "../hub.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "octopus-harness-"));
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

let clock = Date.now();
const hub = new Hub({ stateDir: path.join(tmp, "state"), now: () => clock, pollHoldMs: 500, pickupTimeoutMs: 1500 });
const { port } = await hub.listen({ host: "127.0.0.1", port: 0, allowRemote: false });
const base = `http://127.0.0.1:${port}/octopus/v1`;

async function post(route: string, body: unknown, auth?: string, contentType = "application/json"): Promise<{ status: number; json: any }> {
	const headers: Record<string, string> = { "Content-Type": contentType };
	if (auth) headers.Authorization = auth;
	const res = await fetch(`${base}/${route}`, { method: "POST", headers, body: JSON.stringify(body) });
	return { status: res.status, json: await res.json().catch(() => null) };
}

async function pair(name: string): Promise<string> {
	const { code } = hub.createPairCode();
	const r = await post("pair", { code, name, os: "test/os", hostname: "h" });
	assert.equal(r.status, 200, JSON.stringify(r.json));
	return `Bearer ${r.json.nodeId}.${r.json.secret}`;
}

/** A fake node: polls until stopped and answers every job with respond(). */
function fakeNode(auth: string, respond: (job: any) => Record<string, unknown>): { stop: () => void } {
	let stopped = false;
	(async () => {
		while (!stopped) {
			const r = await post("poll", { mode: "full" }, auth).catch(() => null);
			if (!r || r.status !== 200) return;
			for (const job of r.json.jobs) await post("result", { jobId: job.id, ...respond(job) }, auth);
		}
	})();
	return { stop: () => (stopped = true) };
}

await check("bind: loopback ok, non-loopback needs allowRemote, wildcards and names always refused", () => {
	checkBind({ host: "127.0.0.1", port: 7795, allowRemote: false });
	checkBind({ host: "::1", port: 7795, allowRemote: false });
	assert.throws(() => checkBind({ host: "192.0.2.1", port: 7795, allowRemote: false }), /not loopback/);
	checkBind({ host: "192.0.2.1", port: 7795, allowRemote: true });
	assert.throws(() => checkBind({ host: "0.0.0.0", port: 7795, allowRemote: true }), /wildcard/);
	assert.throws(() => checkBind({ host: "::", port: 7795, allowRemote: true }), /wildcard/);
	assert.throws(() => checkBind({ host: "example.com", port: 7795, allowRemote: true }), /IP address/);
});

await check("pair: wrong code refused", async () => {
	hub.createPairCode();
	const r = await post("pair", { code: "WRONGCODE1", name: "n-wrong" });
	assert.equal(r.status, 403);
});

await check("pair: code is single use", async () => {
	const { code } = hub.createPairCode();
	assert.equal((await post("pair", { code, name: "n-once" })).status, 200);
	assert.equal((await post("pair", { code, name: "n-twice" })).status, 403);
});

await check("pair: code expires after 10 minutes", async () => {
	const { code } = hub.createPairCode();
	clock += PAIR_CODE_TTL_MS + 1;
	assert.equal((await post("pair", { code, name: "n-late" })).status, 403);
});

await check("pair: five wrong guesses burn every outstanding code", async () => {
	const { code } = hub.createPairCode();
	for (let i = 0; i < 5; i++) await post("pair", { code: `BAD${i}BADBAD`, name: "x" });
	assert.equal((await post("pair", { code, name: "n-burned" })).status, 403);
});

await check("pair: bad name refused without consuming the code; duplicate name refused", async () => {
	const { code } = hub.createPairCode();
	assert.equal((await post("pair", { code, name: "../evil" })).status, 400);
	assert.equal((await post("pair", { code, name: "n-once" })).status, 409);
	assert.equal((await post("pair", { code, name: "n-good" })).status, 200);
});

await check("nodes.json stores a hash, never the secret or the code", async () => {
	const { code } = hub.createPairCode();
	const r = await post("pair", { code, name: "n-hash" });
	const text = fs.readFileSync(path.join(tmp, "state", "nodes.json"), "utf8");
	assert.ok(!text.includes(r.json.secret));
	assert.ok(!text.includes(code));
	assert.ok(text.includes("secretHash"));
});

await check("auth: missing, malformed, wrong and revoked secrets refused", async () => {
	const auth = await pair("n-auth");
	assert.equal((await post("poll", {})).status, 401);
	assert.equal((await post("poll", {}, "Bearer nonsense")).status, 401);
	const id = auth.slice(7, 43);
	assert.equal((await post("poll", {}, `Bearer ${id}.${"A".repeat(43)}`)).status, 401);
	hub.revoke("n-auth");
	assert.equal((await post("poll", {}, auth)).status, 401);
	assert.equal(hub.find("n-auth"), undefined);
});

await check("auth: revoke answers a waiting poll with 401", async () => {
	const auth = await pair("n-rev2");
	const poll = post("poll", { mode: "full" }, auth);
	await new Promise((r) => setTimeout(r, 100));
	hub.revoke("n-rev2");
	assert.equal((await poll).status, 401);
});

await check("http: non-JSON content type refused (no browser CSRF)", async () => {
	assert.equal((await post("pair", {}, undefined, "text/plain")).status, 415);
	const res = await fetch(`http://127.0.0.1:${port}/octopus/v1/pair`);
	assert.equal(res.status, 404);
});

await check("exec: round trip through a polling node, listed online with its mode", async () => {
	const auth = await pair("n-exec");
	const node = fakeNode(auth, (j) => ({ stdout: `ran ${j.command}`, stderr: "", exitCode: 0, durationMs: 5 }));
	await new Promise((r) => setTimeout(r, 100));
	const v = hub.list().find((n) => n.name === "n-exec");
	assert.equal(v?.online, true);
	assert.equal(v?.mode, "full");
	const r = await hub.exec("n-exec", { command: "hostname" });
	node.stop();
	assert.equal(r.exitCode, 0);
	assert.equal(r.stdout, "ran hostname");
	assert.match(formatResult(r), /exit: 0/);
});

await check("exec: hub re-caps output at 64 KB and says so", async () => {
	const auth = await pair("n-cap");
	const node = fakeNode(auth, () => ({ stdout: "x".repeat(MAX_OUTPUT_BYTES + 100), stderr: "", exitCode: 0 }));
	await new Promise((r) => setTimeout(r, 100));
	const r = await hub.exec("n-cap", { command: "big" });
	node.stop();
	assert.equal(r.stdout.length, MAX_OUTPUT_BYTES);
	assert.equal(r.truncated, true);
	assert.match(formatResult(r), /truncated/);
});

await check("exec: timeout_s is clamped to 1..900 and sent to the node", async () => {
	const auth = await pair("n-clamp");
	const seen: number[] = [];
	const node = fakeNode(auth, (j) => (seen.push(j.timeoutMs), { exitCode: 0 }));
	await new Promise((r) => setTimeout(r, 100));
	await hub.exec("n-clamp", { command: "a", timeoutS: 99999 });
	await hub.exec("n-clamp", { command: "b", timeoutS: 0 });
	await hub.exec("n-clamp", { command: "c" });
	node.stop();
	assert.deepEqual(seen, [900_000, 1000, 120_000]);
});

await check("exec: refused by node policy is reported as refused", async () => {
	const auth = await pair("n-refuse");
	const node = fakeNode(auth, () => ({ refused: "allowlist is empty" }));
	await new Promise((r) => setTimeout(r, 100));
	const r = await hub.exec("n-refuse", { command: "whoami" });
	node.stop();
	assert.equal(r.refused, "allowlist is empty");
	assert.match(formatResult(r), /refused/);
});

await check("exec: unknown or offline node fails at once", async () => {
	assert.match((await hub.exec("nobody", { command: "x" })).error ?? "", /no paired node/);
	await pair("n-never-polled");
	assert.match((await hub.exec("n-never-polled", { command: "x" })).error ?? "", /offline/);
});

await check("exec: a node that stops polling fails the job after the pickup timeout, not never", async () => {
	const auth = await pair("n-silent");
	await post("poll", { mode: "full" }, auth); // one poll, held 500 ms, then gone
	const t0 = Date.now();
	const r = await hub.exec("n-silent", { command: "x" });
	assert.match(r.error ?? "", /did not pick up/);
	assert.ok(Date.now() - t0 < 3000);
});

await check("exec: abort signal resolves at once", async () => {
	const auth = await pair("n-abort");
	const poll = post("poll", { mode: "full" }, auth); // picks the job up, never answers
	await new Promise((r) => setTimeout(r, 50));
	const ac = new AbortController();
	const p = hub.exec("n-abort", { command: "sleep" }, ac.signal);
	await poll;
	ac.abort();
	assert.match((await p).error ?? "", /aborted/);
});

await check("result: another node cannot answer someone else's job", async () => {
	const a = await pair("n-owner");
	const b = await pair("n-other");
	const poll = post("poll", { mode: "full" }, a);
	await new Promise((r) => setTimeout(r, 50));
	const p = hub.exec("n-owner", { command: "x", timeoutS: 1 });
	const job = (await poll).json.jobs[0];
	assert.equal((await post("result", { jobId: job.id, stdout: "forged", exitCode: 0 }, b)).status, 404);
	assert.equal((await post("result", { jobId: job.id, stdout: "real", exitCode: 0 }, a)).status, 200);
	assert.equal((await p).stdout, "real");
});

await check("exec: a job the node never received fails on its next poll, not after timeout + grace", async () => {
	const auth = await pair("n-lost");
	const poll = post("poll", { mode: "full", running: [] }, auth);
	await new Promise((r) => setTimeout(r, 50));
	const t0 = Date.now();
	const p = hub.exec("n-lost", { command: "x", timeoutS: 600 });
	await poll; // the job went out in this response; pretend it was lost
	void post("poll", { mode: "full", running: [] }, auth);
	const r = await p;
	assert.match(r.error ?? "", /lost the job/);
	assert.equal(r.timedOut, false);
	assert.ok(Date.now() - t0 < 3000);
});

await check("exec: a job the node lists as running is kept", async () => {
	const auth = await pair("n-keep");
	const poll = post("poll", { mode: "full", running: [] }, auth);
	await new Promise((r) => setTimeout(r, 50));
	const p = hub.exec("n-keep", { command: "x", timeoutS: 600 });
	const job = (await poll).json.jobs[0];
	await post("poll", { mode: "full", running: [job.id] }, auth);
	assert.equal((await post("result", { jobId: job.id, stdout: "done", exitCode: 0 }, auth)).status, 200);
	assert.equal((await p).stdout, "done");
});

await check("exec: over-long command refused before it is sent", async () => {
	assert.match((await hub.exec("n-exec", { command: "x".repeat(9000) })).error ?? "", /over 8192 bytes/);
	assert.match((await hub.exec("n-exec", { command: "\u20ac".repeat(3000) })).error ?? "", /over 8192 bytes/);
});

await check("http: a foreign Host header is refused (DNS rebinding)", async () => {
	const http = await import("node:http");
	const status = await new Promise<number>((resolve, reject) => {
		const req = http.request({ host: "127.0.0.1", port, method: "POST", path: "/octopus/v1/pair", headers: { Host: `evil.example:${port}`, "Content-Type": "application/json" } }, (res) => {
			res.resume();
			resolve(res.statusCode ?? 0);
		});
		req.on("error", reject);
		req.end("{}");
	});
	assert.equal(status, 421);
});

await hub.close();
fs.rmSync(tmp, { recursive: true, force: true });
console.log(failures ? `${failures} FAILED` : "all passed");
process.exit(failures ? 1 : 0);
