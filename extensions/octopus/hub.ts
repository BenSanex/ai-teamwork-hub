/**
 * Octopus hub core: node registry, pairing codes, and the HTTP long-poll listener nodes dial
 * into. No pi imports, so test/harness.ts can drive it directly.
 *
 * Protocol (JSON bodies, POST only, Content-Type application/json):
 *   /octopus/v1/pair    {code, name, os, hostname}           -> {nodeId, secret}
 *   /octopus/v1/poll    {os, hostname, mode, version, running} -> {jobs: Job[]}   (held up to POLL_HOLD_MS)
 *   /octopus/v1/result  {jobId, stdout, stderr, exitCode, durationMs, ...} -> {ok: true}
 * poll and result carry "Authorization: Bearer <nodeId>.<secret>". The hub keeps only
 * sha256(secret); the secret is 32 random bytes, so a plain hash is enough.
 */
import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as path from "node:path";

export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 7795;
export const PAIR_CODE_TTL_MS = 10 * 60_000;
export const POLL_HOLD_MS = 25_000;
/** A node with no poll for this long is shown as offline and gets no jobs. */
export const ONLINE_GRACE_MS = 40_000;
/** How long a queued job may wait for the node to pick it up. */
export const PICKUP_TIMEOUT_MS = 30_000;
/** Extra time after the command timeout for the node to kill the tree and upload the result. */
export const RESULT_GRACE_MS = 30_000;
export const DEFAULT_TIMEOUT_S = 120;
export const MAX_TIMEOUT_S = 15 * 60;
export const MAX_OUTPUT_BYTES = 64 * 1024;
const MAX_BODY_BYTES = 1024 * 1024;
/**
 * UTF-8 bytes. The node wraps the command as base64 inside a UTF-16 -EncodedCommand, about 3.8
 * command-line characters per byte, so 8192 bytes stays under the 32,767-character Windows limit.
 */
export const MAX_COMMAND_BYTES = 8192;
const MAX_LOG_BYTES = 5 * 1024 * 1024;
/** Wrong codes allowed before every outstanding code is thrown away. */
const MAX_PAIR_FAILURES = 5;
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTVWXYZ23456789";
const CODE_LENGTH = 10;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export interface HubConfig {
	host: string;
	port: number;
	/** Required to bind anything other than a loopback address. */
	allowRemote: boolean;
}

export interface NodeRecord {
	id: string;
	name: string;
	secretHash: string;
	os: string;
	hostname: string;
	pairedAt: string;
	revokedAt?: string;
}

export interface NodeView {
	id: string;
	name: string;
	os: string;
	hostname: string;
	mode: string;
	online: boolean;
	lastSeen: string | null;
	pairedAt: string;
	revoked: boolean;
}

export interface ExecRequest {
	command: string;
	cwd?: string;
	timeoutS?: number;
}

export interface ExecResult {
	node: string;
	stdout: string;
	stderr: string;
	exitCode: number | null;
	durationMs: number;
	timedOut: boolean;
	truncated: boolean;
	/** Set when the node refused the command (policy) or could not start it. */
	refused?: string;
	error?: string;
}

interface Job {
	id: string;
	command: string;
	cwd?: string;
	timeoutMs: number;
	maxOutputBytes: number;
}

interface Pending {
	job: Job;
	nodeId: string;
	pickedUp: boolean;
	resolve: (r: ExecResult) => void;
	timer: NodeJS.Timeout;
}

interface Live {
	lastSeen: number;
	mode: string;
	poll?: { res: http.ServerResponse; timer: NodeJS.Timeout };
	queue: Job[];
}

export function isLoopback(host: string): boolean {
	if (host === "localhost") return true;
	if (net.isIPv4(host)) return host.startsWith("127.");
	if (net.isIPv6(host)) return host === "::1";
	return false;
}

/** Throws when the address is not allowed: wildcards always, non-loopback without allowRemote. */
export function checkBind(cfg: HubConfig): void {
	if (!net.isIP(cfg.host) && cfg.host !== "localhost") throw new Error(`octopus host must be an IP address, got "${cfg.host}"`);
	if (cfg.host === "0.0.0.0" || cfg.host === "::" || cfg.host === "::0") {
		throw new Error("octopus refuses wildcard binds; name the one interface address nodes should reach");
	}
	if (!isLoopback(cfg.host) && !cfg.allowRemote) {
		throw new Error(`octopus host ${cfg.host} is not loopback; set allowRemote: true in octopus/config.json to bind it`);
	}
	if (!Number.isInteger(cfg.port) || cfg.port < 0 || cfg.port > 65535) throw new Error(`bad octopus port ${cfg.port}`);
}

/** config.json in the state dir, then WORKHUB_OCTOPUS_HOST / _PORT / _ALLOW_REMOTE. */
export function loadConfig(stateDir: string, env: NodeJS.ProcessEnv = process.env): HubConfig {
	let file: Partial<HubConfig> = {};
	try {
		file = JSON.parse(fs.readFileSync(path.join(stateDir, "config.json"), "utf8"));
	} catch {
		// No config: defaults.
	}
	const port = env.WORKHUB_OCTOPUS_PORT ? Number(env.WORKHUB_OCTOPUS_PORT) : file.port;
	return {
		host: env.WORKHUB_OCTOPUS_HOST || file.host || DEFAULT_HOST,
		port: port ?? DEFAULT_PORT,
		allowRemote: env.WORKHUB_OCTOPUS_ALLOW_REMOTE ? env.WORKHUB_OCTOPUS_ALLOW_REMOTE === "1" : file.allowRemote === true,
	};
}

function sha256(s: string): string {
	return createHash("sha256").update(s).digest("hex");
}

function hashEquals(a: string, b: string): boolean {
	const x = Buffer.from(a, "hex");
	const y = Buffer.from(b, "hex");
	return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}

function clip(s: unknown, max: number): { text: string; clipped: boolean } {
	const text = typeof s === "string" ? s : "";
	const buf = Buffer.from(text, "utf8");
	if (buf.length <= max) return { text, clipped: false };
	return { text: buf.subarray(0, max).toString("utf8"), clipped: true };
}

function str(v: unknown, max = 256): string {
	return typeof v === "string" ? v.slice(0, max) : "";
}

export interface HubOptions {
	stateDir: string;
	now?: () => number;
	/** Test hook: shorter long-poll hold. */
	pollHoldMs?: number;
	pickupTimeoutMs?: number;
}

export class Hub {
	readonly stateDir: string;
	private readonly nodesFile: string;
	private readonly execLog: string;
	private readonly now: () => number;
	private readonly pollHoldMs: number;
	private readonly pickupTimeoutMs: number;
	private nodes: NodeRecord[] = [];
	private live = new Map<string, Live>();
	private codes = new Map<string, number>(); // sha256(code) -> expiry
	private pairFailures = 0;
	private pending = new Map<string, Pending>();
	private server?: http.Server;
	address?: { host: string; port: number };

	constructor(opts: HubOptions) {
		this.stateDir = opts.stateDir;
		this.nodesFile = path.join(opts.stateDir, "nodes.json");
		this.execLog = path.join(opts.stateDir, "exec.log");
		this.now = opts.now ?? Date.now;
		this.pollHoldMs = opts.pollHoldMs ?? POLL_HOLD_MS;
		this.pickupTimeoutMs = opts.pickupTimeoutMs ?? PICKUP_TIMEOUT_MS;
		fs.mkdirSync(this.stateDir, { recursive: true });
		try {
			const raw = JSON.parse(fs.readFileSync(this.nodesFile, "utf8"));
			if (Array.isArray(raw?.nodes)) this.nodes = raw.nodes;
		} catch {
			// Missing on first run. A corrupt file is also ignored and overwritten on the next save.
		}
	}

	private save(): void {
		const tmp = `${this.nodesFile}.tmp`;
		fs.writeFileSync(tmp, JSON.stringify({ nodes: this.nodes }, null, 2) + "\n");
		fs.renameSync(tmp, this.nodesFile);
	}

	private audit(entry: Record<string, unknown>): void {
		try {
			if ((fs.statSync(this.execLog, { throwIfNoEntry: false })?.size ?? 0) > MAX_LOG_BYTES) fs.renameSync(this.execLog, `${this.execLog}.1`);
			fs.appendFileSync(this.execLog, JSON.stringify({ t: new Date(this.now()).toISOString(), ...entry }) + "\n");
		} catch {
			// Audit is best effort; the node keeps its own log.
		}
	}

	hasActiveNodes(): boolean {
		return this.nodes.some((n) => !n.revokedAt);
	}

	createPairCode(): { code: string; expiresAt: string } {
		let code = "";
		for (let i = 0; i < CODE_LENGTH; i++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
		const expiry = this.now() + PAIR_CODE_TTL_MS;
		this.codes.set(sha256(code), expiry);
		this.pairFailures = 0;
		return { code, expiresAt: new Date(expiry).toISOString() };
	}

	/** Consumes the code only on success. Returns the new node's id and secret, or an error and HTTP status. */
	redeem(code: string, name: string, os: string, hostname: string): { nodeId: string; secret: string } | { error: string; status: number } {
		const now = this.now();
		for (const [h, exp] of this.codes) if (exp <= now) this.codes.delete(h);
		const h = sha256(code.trim().toUpperCase());
		if (!this.codes.has(h)) {
			if (++this.pairFailures >= MAX_PAIR_FAILURES) {
				this.codes.clear();
				this.pairFailures = 0;
			}
			return { error: "invalid or expired pairing code", status: 403 };
		}
		if (!NAME_RE.test(name)) return { error: "name must be 1-64 of A-Z a-z 0-9 . _ - and start with a letter or digit", status: 400 };
		if (this.nodes.some((n) => !n.revokedAt && n.name.toLowerCase() === name.toLowerCase())) {
			return { error: `a node named ${name} is already paired; revoke it first`, status: 409 };
		}
		this.codes.delete(h);
		const secret = randomBytes(32).toString("base64url");
		const node: NodeRecord = {
			id: randomUUID(),
			name,
			secretHash: sha256(secret),
			os: str(os, 64),
			hostname: str(hostname, 128),
			pairedAt: new Date(now).toISOString(),
		};
		this.nodes.push(node);
		this.save();
		this.audit({ event: "paired", node: name, id: node.id });
		return { nodeId: node.id, secret };
	}

	revoke(nameOrId: string): NodeRecord | null {
		const node = this.find(nameOrId);
		if (!node) return null;
		node.revokedAt = new Date(this.now()).toISOString();
		this.save();
		const live = this.live.get(node.id);
		if (live?.poll) {
			clearTimeout(live.poll.timer);
			sendJson(live.poll.res, 401, { error: "revoked" });
		}
		this.live.delete(node.id);
		for (const [id, p] of this.pending) {
			if (p.nodeId === node.id) this.finish(id, failResult(node.name, "node revoked"));
		}
		this.audit({ event: "revoked", node: node.name, id: node.id });
		return node;
	}

	/** Active (not revoked) node by exact id or case-insensitive name. */
	find(nameOrId: string): NodeRecord | undefined {
		const key = nameOrId.trim().toLowerCase();
		return this.nodes.find((n) => !n.revokedAt && (n.id === nameOrId.trim() || n.name.toLowerCase() === key));
	}

	authenticate(header: string | undefined): NodeRecord | null {
		const m = /^Bearer ([0-9a-f-]{36})\.([A-Za-z0-9_-]{20,128})$/.exec(header ?? "");
		if (!m) return null;
		const node = this.nodes.find((n) => n.id === m[1]);
		if (!node || node.revokedAt) return null;
		return hashEquals(sha256(m[2]), node.secretHash) ? node : null;
	}

	list(includeRevoked = false): NodeView[] {
		const now = this.now();
		return this.nodes
			.filter((n) => includeRevoked || !n.revokedAt)
			.map((n) => {
				const live = this.live.get(n.id);
				return {
					id: n.id,
					name: n.name,
					os: n.os,
					hostname: n.hostname,
					mode: live?.mode ?? "unknown",
					online: !n.revokedAt && !!live && (!!live.poll || now - live.lastSeen < ONLINE_GRACE_MS),
					lastSeen: live ? new Date(live.lastSeen).toISOString() : null,
					pairedAt: n.pairedAt,
					revoked: !!n.revokedAt,
				};
			});
	}

	/** Never throws; resolves within timeout + pickup + grace even if the node goes silent. */
	exec(nameOrId: string, req: ExecRequest, signal?: AbortSignal): Promise<ExecResult> {
		const node = this.find(nameOrId);
		if (!node) return Promise.resolve(failResult(nameOrId, `no paired node "${nameOrId}"`));
		const view = this.list().find((v) => v.id === node.id);
		if (!view?.online) return Promise.resolve(failResult(node.name, `node ${node.name} is offline (last seen ${view?.lastSeen ?? "never since hub start"})`));
		const command = req.command ?? "";
		if (!command.trim()) return Promise.resolve(failResult(node.name, "empty command"));
		if (Buffer.byteLength(command, "utf8") > MAX_COMMAND_BYTES) return Promise.resolve(failResult(node.name, `command is over ${MAX_COMMAND_BYTES} bytes`));
		const timeoutS = Math.min(Math.max(Math.round(req.timeoutS ?? DEFAULT_TIMEOUT_S), 1), MAX_TIMEOUT_S);
		const job: Job = { id: randomUUID(), command, cwd: req.cwd || undefined, timeoutMs: timeoutS * 1000, maxOutputBytes: MAX_OUTPUT_BYTES };
		const startedAt = this.now();
		this.audit({ event: "exec", node: node.name, job: job.id, command, cwd: job.cwd ?? null, timeoutS });

		return new Promise<ExecResult>((resolve) => {
			const timer = setTimeout(() => {
				this.finish(job.id, failResult(node.name, `${node.name} did not pick up the job within ${this.pickupTimeoutMs / 1000}s`, this.now() - startedAt));
			}, this.pickupTimeoutMs);
			this.pending.set(job.id, { job, nodeId: node.id, pickedUp: false, resolve, timer });
			if (signal) {
				if (signal.aborted) this.finish(job.id, failResult(node.name, "aborted"));
				else signal.addEventListener("abort", () => this.finish(job.id, failResult(node.name, "aborted by the agent (the node may still finish it)")), { once: true });
			}
			const live = this.live.get(node.id);
			// Already finished (aborted), or the node vanished and the pickup timer covers it.
			if (!live || !this.pending.has(job.id)) return;
			live.queue.push(job);
			this.flush(node.id);
		});
	}

	private finish(jobId: string, result: ExecResult): void {
		const p = this.pending.get(jobId);
		if (!p) return;
		this.pending.delete(jobId);
		clearTimeout(p.timer);
		const live = this.live.get(p.nodeId);
		if (live) live.queue = live.queue.filter((j) => j.id !== jobId);
		this.audit({ event: "result", node: result.node, job: jobId, exitCode: result.exitCode, timedOut: result.timedOut, truncated: result.truncated, refused: result.refused ?? null, error: result.error ?? null, durationMs: result.durationMs });
		p.resolve(result);
	}

	/** Hand queued jobs to the node's waiting poll, if there is one. */
	private flush(nodeId: string): void {
		const live = this.live.get(nodeId);
		if (!live?.poll || live.queue.length === 0) return;
		const jobs = live.queue.splice(0);
		const { res, timer } = live.poll;
		live.poll = undefined;
		clearTimeout(timer);
		for (const j of jobs) {
			const p = this.pending.get(j.id);
			if (!p) continue;
			p.pickedUp = true;
			clearTimeout(p.timer);
			p.timer = setTimeout(
				() => this.finish(j.id, failResult(this.nameOf(nodeId), `no result within ${j.timeoutMs / 1000}s + ${RESULT_GRACE_MS / 1000}s grace`)),
				j.timeoutMs + RESULT_GRACE_MS,
			);
		}
		sendJson(res, 200, { jobs: jobs.filter((j) => this.pending.has(j.id)) });
	}

	private nameOf(nodeId: string): string {
		return this.nodes.find((n) => n.id === nodeId)?.name ?? nodeId;
	}

	async listen(cfg: HubConfig): Promise<{ host: string; port: number }> {
		checkBind(cfg);
		const server = http.createServer((req, res) => {
			this.handle(req, res).catch(() => {
				if (!res.headersSent) sendJson(res, 500, { error: "internal error" });
			});
		});
		server.requestTimeout = 60_000;
		server.headersTimeout = 15_000;
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(cfg.port, cfg.host, () => {
				server.off("error", reject);
				resolve();
			});
		});
		this.server = server;
		const addr = server.address() as net.AddressInfo;
		this.address = { host: cfg.host, port: addr.port };
		return this.address;
	}

	async close(): Promise<void> {
		for (const [id, p] of this.pending) this.finish(id, failResult(this.nameOf(p.nodeId), "hub shutting down"));
		for (const live of this.live.values()) {
			if (live.poll) {
				clearTimeout(live.poll.timer);
				sendJson(live.poll.res, 503, { error: "hub shutting down" });
			}
		}
		this.live.clear();
		const s = this.server;
		this.server = undefined;
		this.address = undefined;
		if (s) {
			s.closeAllConnections();
			await new Promise<void>((r) => s.close(() => r()));
		}
	}

	private hostAllowed(host: string | undefined): boolean {
		if (!this.address || !host) return false;
		const { host: h, port } = this.address;
		const ok = new Set([`${h.includes(":") ? `[${h}]` : h}:${port}`]);
		if (isLoopback(h)) for (const alias of ["localhost", "127.0.0.1", "[::1]"]) ok.add(`${alias}:${port}`);
		return ok.has(host.toLowerCase());
	}

	private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
		const url = (req.url ?? "").split("?")[0];
		// Defeats DNS rebinding: a page that rebinds its own name to this address still sends its own Host.
		if (!this.hostAllowed(req.headers.host)) return sendJson(res, 421, { error: "wrong Host header; use the hub address exactly as octopus_pair printed it" });
		if (req.method !== "POST" || !url.startsWith("/octopus/v1/")) return sendJson(res, 404, { error: "not found" });
		// Browsers cannot send application/json cross-origin without a preflight this server never answers.
		if (!/^application\/json\b/i.test(req.headers["content-type"] ?? "")) return sendJson(res, 415, { error: "application/json required" });
		const body = await readJson(req);
		if (body === undefined) return sendJson(res, 400, { error: "bad or oversized JSON body" });

		if (url === "/octopus/v1/pair") {
			const out = this.redeem(str(body.code, 64), str(body.name, 64), str(body.os, 64), str(body.hostname, 128));
			if ("error" in out) return sendJson(res, out.status, { error: out.error });
			return sendJson(res, 200, out);
		}

		const node = this.authenticate(req.headers.authorization);
		if (!node) return sendJson(res, 401, { error: "unauthorized" });

		if (url === "/octopus/v1/poll") {
			let live = this.live.get(node.id);
			if (!live) {
				live = { lastSeen: this.now(), mode: "unknown", queue: [] };
				this.live.set(node.id, live);
			}
			live.lastSeen = this.now();
			live.mode = str(body.mode, 32) || "unknown";
			// A job handed to an earlier poll that the node does not list as running never reached it
			// (dropped response, node restart). Fail it now instead of after timeout + grace.
			if (Array.isArray(body.running)) {
				const running = new Set(body.running.filter((x): x is string => typeof x === "string"));
				for (const [id, p] of this.pending) {
					if (p.nodeId === node.id && p.pickedUp && !running.has(id)) this.finish(id, failResult(node.name, "the node lost the job before running it (reconnect or restart); not run"));
				}
			}
			if (body.os) node.os = str(body.os, 64);
			if (body.hostname) node.hostname = str(body.hostname, 128);
			if (live.poll) {
				// A newer poll replaces the old one (reconnect after a dropped socket).
				clearTimeout(live.poll.timer);
				sendJson(live.poll.res, 200, { jobs: [] });
			}
			const timer = setTimeout(() => {
				if (live.poll?.res === res) {
					live.poll = undefined;
					live.lastSeen = this.now();
					sendJson(res, 200, { jobs: [] });
				}
			}, this.pollHoldMs);
			live.poll = { res, timer };
			res.on("close", () => {
				if (live.poll?.res === res) {
					clearTimeout(timer);
					live.poll = undefined;
				}
			});
			this.flush(node.id);
			return;
		}

		if (url === "/octopus/v1/result") {
			const jobId = str(body.jobId, 64);
			const p = this.pending.get(jobId);
			if (!p || p.nodeId !== node.id) return sendJson(res, 404, { error: "unknown job" });
			const live = this.live.get(node.id);
			if (live) live.lastSeen = this.now();
			// Re-cap here too: the node's own cap is not trusted.
			const out = clip(body.stdout, MAX_OUTPUT_BYTES);
			const errOut = clip(body.stderr, MAX_OUTPUT_BYTES);
			const result: ExecResult = {
				node: node.name,
				stdout: out.text,
				stderr: errOut.text,
				exitCode: typeof body.exitCode === "number" ? body.exitCode : null,
				durationMs: typeof body.durationMs === "number" ? body.durationMs : 0,
				timedOut: body.timedOut === true,
				truncated: body.truncated === true || out.clipped || errOut.clipped,
			};
			if (body.refused) result.refused = str(body.refused, 500);
			if (body.error) result.error = str(body.error, 500);
			this.finish(jobId, result);
			return sendJson(res, 200, { ok: true });
		}

		return sendJson(res, 404, { error: "not found" });
	}
}

function failResult(node: string, error: string, durationMs = 0): ExecResult {
	return { node, stdout: "", stderr: "", exitCode: null, durationMs, timedOut: false, truncated: false, error };
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
	if (res.headersSent || res.destroyed) return;
	const text = JSON.stringify(body);
	res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text), "Cache-Control": "no-store" });
	res.end(text);
}

function readJson(req: http.IncomingMessage): Promise<Record<string, unknown> | undefined> {
	return new Promise((resolve) => {
		const chunks: Buffer[] = [];
		let size = 0;
		let done = false;
		req.on("data", (c: Buffer) => {
			size += c.length;
			if (size > MAX_BODY_BYTES) {
				done = true;
				resolve(undefined);
				req.destroy();
				return;
			}
			chunks.push(c);
		});
		req.on("end", () => {
			if (done) return;
			try {
				const v = JSON.parse(Buffer.concat(chunks).toString("utf8"));
				resolve(v && typeof v === "object" && !Array.isArray(v) ? v : undefined);
			} catch {
				resolve(undefined);
			}
		});
		req.on("error", () => resolve(undefined));
	});
}

/** Text for node_exec: header line, then the two streams. */
export function formatResult(r: ExecResult): string {
	if (r.refused) return `node ${r.node} refused the command: ${r.refused}`;
	const head = [`node: ${r.node}`, `exit: ${r.exitCode ?? "none"}`, `duration: ${r.durationMs} ms`];
	if (r.timedOut) head.push("TIMED OUT (process tree killed)");
	if (r.truncated) head.push(`output truncated to ${MAX_OUTPUT_BYTES / 1024} KB per stream`);
	if (r.error) head.push(`error: ${r.error}`);
	const parts = [head.join("  ")];
	if (r.stdout) parts.push(`--- stdout ---\n${r.stdout.replace(/\s+$/, "")}`);
	if (r.stderr) parts.push(`--- stderr ---\n${r.stderr.replace(/\s+$/, "")}`);
	if (!r.stdout && !r.stderr && !r.error) parts.push("(no output)");
	return parts.join("\n");
}
