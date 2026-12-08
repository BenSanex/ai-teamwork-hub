// Sign-in pieces for the remote (HTTPS) listener: the access secret, server-side sessions, the
// login rate limiter and the session cookie. Nothing here logs a secret or a session token.
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import { spawnSync } from "node:child_process";

export const SESSION_COOKIE = "__Host-workhub_session";
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MIN_SECRET_LENGTH = 32;

/** Owner-only access: secrets and session hashes must not be readable by other local users. */
export function restrictToCurrentUser(file: string): void {
	if (process.platform === "win32") {
		const user = os.userInfo().username;
		const account = process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${user}` : user;
		const r = spawnSync("icacls", [file, "/inheritance:r", "/grant:r", `${account}:F`], { windowsHide: true, encoding: "utf8" });
		if (r.error || r.status !== 0) {
			throw new Error(`could not restrict ${file} to ${account}: ${r.error?.message ?? (r.stdout + r.stderr).trim()}`);
		}
		return;
	}
	fs.chmodSync(file, 0o600);
}

export function loadOrCreateSecret(file: string): string {
	if (fs.existsSync(file)) {
		const secret = fs.readFileSync(file, "utf8").trim();
		if (secret.length < MIN_SECRET_LENGTH) throw new Error(`access secret in ${file} is shorter than ${MIN_SECRET_LENGTH} characters; replace or delete it`);
		restrictToCurrentUser(file);
		return secret;
	}
	const secret = crypto.randomBytes(32).toString("base64url");
	fs.writeFileSync(file, secret + "\n", { flag: "wx" });
	try {
		restrictToCurrentUser(file);
	} catch (err) {
		fs.rmSync(file, { force: true });
		throw err;
	}
	return secret;
}

function sha256(value: string): Buffer {
	return crypto.createHash("sha256").update(value).digest();
}

/** Digests first, so a length difference does not leak through timingSafeEqual. */
export function secretMatches(input: string, secret: string): boolean {
	return crypto.timingSafeEqual(sha256(input), sha256(secret));
}

/** Only sha256(token) is kept, in memory and on disk, so the file alone cannot be replayed as a cookie.
 * The file also records sha256(access secret): a rotated secret signs every session out. */
export class SessionStore {
	private readonly file: string;
	private readonly ttlMs: number;
	private readonly secretHash: string;
	private readonly sessions = new Map<string, number>();

	constructor(file: string, secret: string, ttlMs = SESSION_TTL_MS) {
		this.file = file;
		this.ttlMs = ttlMs;
		this.secretHash = sha256(secret).toString("hex");
		try {
			const data = JSON.parse(fs.readFileSync(file, "utf8"));
			if (data?.secretHash === this.secretHash) {
				for (const [hash, expiresAt] of Object.entries(data.sessions ?? {})) {
					if (typeof expiresAt === "number") this.sessions.set(hash, expiresAt);
				}
			}
		} catch {
			// missing or corrupt: start empty
		}
		this.prune();
	}

	create(): string {
		const token = crypto.randomBytes(32).toString("base64url");
		this.sessions.set(sha256(token).toString("hex"), Date.now() + this.ttlMs);
		this.save();
		return token;
	}

	validate(token: string | undefined): boolean {
		if (!token) return false;
		const expiresAt = this.sessions.get(sha256(token).toString("hex"));
		return expiresAt !== undefined && expiresAt > Date.now();
	}

	revoke(token: string | undefined): void {
		if (!token) return;
		if (this.sessions.delete(sha256(token).toString("hex"))) this.save();
	}

	private prune(): void {
		const now = Date.now();
		for (const [hash, expiresAt] of this.sessions) if (expiresAt <= now) this.sessions.delete(hash);
	}

	private save(): void {
		this.prune();
		const tmp = `${this.file}.tmp`;
		fs.writeFileSync(tmp, JSON.stringify({ secretHash: this.secretHash, sessions: Object.fromEntries(this.sessions) }));
		// The ACL travels with the renamed file, so the live file is never briefly world-readable.
		restrictToCurrentUser(tmp);
		fs.renameSync(tmp, this.file);
	}
}

export interface LimiterOptions {
	maxPerIp?: number;
	maxGlobal?: number;
	windowMs?: number;
}

export type LimiterVerdict = { ok: true } | { ok: false; retryAfterSec: number };

/** Failed sign-ins per remote IP, plus a global cap so many source addresses cannot multiply the guesses. */
export class LoginRateLimiter {
	private readonly maxPerIp: number;
	private readonly maxGlobal: number;
	private readonly windowMs: number;
	private readonly byIp = new Map<string, number[]>();
	private all: number[] = [];

	constructor(opts: LimiterOptions = {}) {
		this.maxPerIp = opts.maxPerIp ?? 5;
		this.maxGlobal = opts.maxGlobal ?? 300;
		this.windowMs = opts.windowMs ?? 15 * 60 * 1000;
	}

	check(ip: string): LimiterVerdict {
		const now = Date.now();
		const recent = (list: number[]): number[] => list.filter((t) => t > now - this.windowMs);
		const mine = recent(this.byIp.get(ip) ?? []);
		this.all = recent(this.all);
		this.evict(now);
		const locked = mine.length >= this.maxPerIp ? mine : this.all.length >= this.maxGlobal ? this.all : null;
		if (!locked) return { ok: true };
		return { ok: false, retryAfterSec: Math.max(1, Math.ceil((locked[0] + this.windowMs - now) / 1000)) };
	}

	fail(ip: string): void {
		const now = Date.now();
		const mine = (this.byIp.get(ip) ?? []).filter((t) => t > now - this.windowMs);
		mine.push(now);
		this.byIp.set(ip, mine);
		this.all.push(now);
		this.evict(now);
	}

	/** Drops per-IP entries whose failures have all aged out, so the map cannot grow without bound. */
	private evict(now: number): void {
		for (const [ip, times] of this.byIp) if (times[times.length - 1] <= now - this.windowMs) this.byIp.delete(ip);
	}

	succeed(ip: string): void {
		this.byIp.delete(ip);
	}
}

export function parseCookies(header: string | undefined): Record<string, string> {
	const out: Record<string, string> = {};
	for (const part of (header ?? "").split(";")) {
		const eq = part.indexOf("=");
		if (eq === -1) continue;
		const name = part.slice(0, eq).trim();
		if (name && !(name in out)) out[name] = part.slice(eq + 1).trim();
	}
	return out;
}

export function sessionCookie(token: string): string {
	return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_TTL_MS / 1000}`;
}

export function clearedSessionCookie(): string {
	return `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;
}
