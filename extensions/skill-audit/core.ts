/**
 * Skill audit core: target rules, proposal checks, the approval page, apply/undo with a journal,
 * rejections, locks, and the curator's use scan. No pi imports, so the harness can drive all of
 * it against a temp dir.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";

export const MAX_PROPOSALS = 12;
// Hermes curator thresholds as the user set them: unused 30 days is stale, 90 days is offered for archive.
export const STALE_DAYS = 30;
export const ARCHIVE_DAYS = 90;
const MAX_TEXT = 20_000;
const MAX_QUOTE = 400;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface Roots {
	/** <agentDir>: AGENTS.md and agents/*.md live here, and the audit's own state under skill-audit/. */
	agentDir: string;
	/** ~/.claude: skills/<name>/... and agents/*.md. */
	claudeDir: string;
}

export type TargetKind = "agents-md" | "skill" | "agent";
export type Op = "replace" | "append" | "create";

export interface Evidence {
	quote: string;
	source: string;
	/** Set when source is a chat anchor the board can jump to. */
	anchor?: string;
}

export interface Proposal {
	id: string;
	target: string;
	kind: TargetKind;
	op: Op;
	/** replace only: the exact text that must still be in the file. */
	old?: string;
	new: string;
	why: string;
	category: string;
	evidence: Evidence[];
	sensitive: string[];
	/** Date the user last left this same change unticked, when they did. */
	rejectedBefore?: string;
}

export interface ArchiveItem {
	id: string;
	/** The skill's SKILL.md or the agent definition. */
	target: string;
	kind: "skill" | "agent";
	lastUsed: string | null;
	sensitive: string[];
}

export interface StaleItem {
	target: string;
	kind: "skill" | "agent";
	lastUsed: string | null;
}

export interface AuditFile {
	auditId: string;
	createdAt: string;
	since: string;
	until: string;
	/** How the review ran: trigger, model, iterations, cache use, end status. */
	review?: Record<string, unknown>;
	proposals: Proposal[];
	archive: ArchiveItem[];
	stale?: StaleItem[];
	rejected: { id: string; reason: string }[];
}

export interface JournalEntry {
	entryId: string;
	auditId: string;
	itemId: string;
	op: Op | "archive";
	target: string;
	at: string;
	beforeHash: string | null;
	afterHash: string | null;
	/** Full file content before the change; null when the apply created the file. */
	before: string | null;
	/** archive only: where the file or skill folder went, and where it came from. */
	movedFrom?: string;
	movedTo?: string;
	/** create only: folders the apply made, removed again on undo when empty. */
	createdDirs?: string[];
	undoneAt?: string;
}

export interface AuditState {
	/** End of the last audited window; the next audit reads from here. */
	lastAuditAt?: string;
	/** Anchor (role:timestamp) of the last message the previous audit covered; the next review proposes only from after it. */
	lastAuditAnchor?: string;
	lastAuditId?: string;
	/** Skills, agent definitions or "AGENTS.md" the user locked: never proposed for change or archive. */
	locked?: string[];
	usage?: { scannedTo?: string; coverageFrom?: string; lastUsed: Record<string, string> };
	/** Proposals the user left unticked on a submitted page; the auditor is told not to repeat them. */
	rejections?: Rejection[];
}

export interface Rejection {
	auditId: string;
	id: string;
	target: string;
	/** rejectionKey of the change, so a repeat is recognised whatever its id or wording of why. */
	key: string;
	date: string;
	summary: string;
}

export const REJECTION_DAYS = 60;
const REJECTION_KEEP_DAYS = 180;

/** Same target and same change (whitespace and case folded) give the same key. */
export function rejectionKey(p: { target: string; op: string; old?: string; new: string }): string {
	const fold = (t: string) => t.replace(/\s+/g, " ").trim().toLowerCase();
	return sha256(`${norm(p.target)}\u0000${p.op}\u0000${fold(p.old ?? "")}\u0000${fold(p.new)}`).slice(0, 16);
}

/** Rejections from the last REJECTION_DAYS, newest first. */
export function recentRejections(state: AuditState, now = new Date()): Rejection[] {
	const cutoff = now.getTime() - REJECTION_DAYS * DAY_MS;
	return (state.rejections ?? []).filter((r) => Date.parse(r.date) >= cutoff).sort((a, b) => b.date.localeCompare(a.date));
}

/** Marks proposals that repeat a recent rejection, so the page can say so. */
export function markRejected(proposals: Proposal[], state: AuditState, now = new Date()): void {
	const recent = recentRejections(state, now);
	for (const p of proposals) {
		const hit = recent.find((r) => r.key === rejectionKey(p));
		if (hit) p.rejectedBefore = hit.date;
	}
}

/**
 * Records the proposals the user left unticked on the submitted page (ticked comes from their answer,
 * so calling it again gives the same result). Records older than REJECTION_KEEP_DAYS are dropped.
 */
export function recordRejections(roots: Roots, audit: AuditFile, ticked: string[], now = new Date()): void {
	const state = readState(roots);
	const keepFrom = now.getTime() - REJECTION_KEEP_DAYS * DAY_MS;
	const tickedSet = new Set(ticked.map((t) => t.trim().toUpperCase()));
	const list = (state.rejections ?? []).filter((r) => Date.parse(r.date) >= keepFrom && r.auditId !== audit.auditId);
	for (const p of audit.proposals) {
		if (tickedSet.has(p.id)) continue;
		list.push({ auditId: audit.auditId, id: p.id, target: p.target, key: rejectionKey(p), date: now.toISOString(), summary: p.new.replace(/\s+/g, " ").trim().slice(0, 160) });
	}
	state.rejections = list;
	writeState(roots, state);
}

// ---------- paths ----------

const norm = (p: string) => (process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p));

function isInside(child: string, parent: string): boolean {
	const rel = path.relative(norm(parent), norm(child));
	return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function auditDir(roots: Roots): string {
	return path.join(roots.agentDir, "skill-audit");
}

function skillsRoot(roots: Roots): string {
	return path.join(roots.claudeDir, "skills");
}

function agentDirs(roots: Roots): string[] {
	return [path.join(roots.agentDir, "agents"), path.join(roots.claudeDir, "agents")];
}

export function isExcludedSkill(name: string): boolean {
	return name.toLowerCase() === "synced" || /^twg/i.test(name);
}

/**
 * Every component from the root down to the deepest existing part must be a plain directory or
 * file (no symlink or junction), and that part's real path must stay under the root's real path.
 */
function checkNoLinks(root: string, target: string): string | null {
	let realRoot: string;
	try {
		realRoot = fs.realpathSync.native(root);
	} catch {
		return `${root} does not exist`;
	}
	const rel = path.relative(root, target);
	let cur = root;
	for (const part of rel.split(path.sep)) {
		cur = path.join(cur, part);
		let st: fs.Stats;
		try {
			st = fs.lstatSync(cur);
		} catch {
			break;
		}
		if (st.isSymbolicLink()) return `${cur} is a link or junction`;
		let real: string;
		try {
			real = fs.realpathSync.native(cur);
		} catch {
			return `${cur} cannot be resolved`;
		}
		if (!isInside(real, realRoot)) return `${cur} resolves outside ${root}`;
	}
	return null;
}

export type TargetCheck = { ok: true; abs: string; kind: TargetKind; root: string; skill?: string } | { ok: false; reason: string };

/** The only files the audit may write: AGENTS.md, skill files, agent definitions. */
export function checkTarget(roots: Roots, raw: unknown): TargetCheck {
	if (typeof raw !== "string" || !raw.trim()) return { ok: false, reason: "no target" };
	if (!path.isAbsolute(raw.trim())) return { ok: false, reason: "target must be an absolute path" };
	const abs = path.resolve(raw.trim());
	// A colon past the drive letter is an NTFS alternate data stream.
	if (abs.slice(path.parse(abs).root.length).includes(":")) return { ok: false, reason: "target has a colon in it" };
	const base = path.basename(abs);

	if (norm(abs) === norm(path.join(roots.agentDir, "AGENTS.md"))) {
		const bad = checkNoLinks(roots.agentDir, abs);
		return bad ? { ok: false, reason: bad } : { ok: true, abs, kind: "agents-md", root: roots.agentDir };
	}
	for (const dir of agentDirs(roots)) {
		if (norm(path.dirname(abs)) !== norm(dir)) continue;
		if (!/\.md$/i.test(base)) return { ok: false, reason: "agent definitions are .md files" };
		const bad = checkNoLinks(dir, abs);
		return bad ? { ok: false, reason: bad } : { ok: true, abs, kind: "agent", root: dir };
	}
	const skills = skillsRoot(roots);
	if (isInside(abs, skills)) {
		const parts = path.relative(skills, abs).split(path.sep);
		if (parts.length < 2) return { ok: false, reason: "a skill target is a file inside skills/<name>/" };
		const name = parts[0];
		if (isExcludedSkill(name)) return { ok: false, reason: `skill ${name} is excluded from the audit` };
		const bad = checkNoLinks(skills, abs);
		return bad ? { ok: false, reason: bad } : { ok: true, abs, kind: "skill", root: skills, skill: name };
	}
	return { ok: false, reason: "target is outside AGENTS.md, ~/.claude/skills and the agent definition folders" };
}

/** Everything the review may propose changes to, and the curator may offer to archive. */
export function listTargets(roots: Roots): { agentsMd: string | null; skills: string[]; agents: string[] } {
	const agentsMd = path.join(roots.agentDir, "AGENTS.md");
	const skills: string[] = [];
	try {
		for (const d of fs.readdirSync(skillsRoot(roots), { withFileTypes: true })) {
			if (!d.isDirectory() || isExcludedSkill(d.name)) continue;
			const f = path.join(skillsRoot(roots), d.name, "SKILL.md");
			if (fs.existsSync(f) && checkTarget(roots, f).ok) skills.push(f);
		}
	} catch {
		// no skills folder
	}
	const agents: string[] = [];
	for (const dir of agentDirs(roots)) {
		try {
			for (const f of fs.readdirSync(dir)) {
				const p = path.join(dir, f);
				if (/\.md$/i.test(f) && checkTarget(roots, p).ok) agents.push(p);
			}
		} catch {
			// no such folder
		}
	}
	return { agentsMd: fs.existsSync(agentsMd) ? agentsMd : null, skills: skills.sort(), agents: agents.sort() };
}

// ---------- sensitivity ----------

const SENSITIVE: { label: string; re: RegExp }[] = [
	{ label: "network call", re: /https?:\/\/|\b(curl|wget|Invoke-WebRequest|Invoke-RestMethod|iwr|irm|web_fetch|web_search|ssh|scp|sftp|net use)\b|\bfetch\(|\\\\\d+\.\d+\.\d+\.\d+/gi },
	{ label: "credentials", re: /\b(passwords?|passwd|secrets?|tokens?|api[ _-]?keys?|credentials?|bearer|private key)\b|auth\.json|\.pem\b|\.pfx\b/gi },
	{ label: "merge/approve/push", re: /\b(merge[sd]?|merging|approv\w*|push(es|ed|ing)?|force-push|auto-?merge|publish\w*|post(s|ed|ing)? (as|under))\b|--force\b/gi },
];
// Words that make up the user's approval gates; fewer of them after a change means a rule got weaker.
const GATE_RE = /\b(never|do not|don't|must not|only (if|when|after)|ask the user|the user's ok|the user's explicit|approv\w*|safeguard|gate[sd]?|confirm\w*|wait for)\b/gi;

function count(re: RegExp, text: string): number {
	return (text.match(re) ?? []).length;
}

/** Why a change needs a careful look; empty when none applies. */
export function sensitiveReasons(oldText: string, newText: string): string[] {
	const out: string[] = [];
	for (const { label, re } of SENSITIVE) if (count(re, newText) > count(re, oldText)) out.push(label);
	if (count(GATE_RE, newText) < count(GATE_RE, oldText)) out.push("weakens an approval rule");
	return out;
}

// ---------- proposals ----------

const ANCHOR_RE = /^(user|custom|assistant):\d{1,16}$/;

function str(v: unknown, max: number): string {
	return typeof v === "string" ? v.slice(0, max) : "";
}

function eolOf(text: string): "\r\n" | "\n" {
	return text.includes("\r\n") ? "\r\n" : "\n";
}

function toEol(text: string, eol: string): string {
	const lf = text.replace(/\r\n/g, "\n");
	return eol === "\n" ? lf : lf.replace(/\n/g, eol);
}

function occurrences(hay: string, needle: string): number {
	if (!needle) return 0;
	let n = 0;
	for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + needle.length)) n++;
	return n;
}

/** What a lock names: "AGENTS.md", a skill's folder name, or an agent definition's file name. */
export function lockName(target: { kind: TargetKind; abs: string; skill?: string }): string {
	return target.kind === "agents-md" ? "AGENTS.md" : target.kind === "skill" ? target.skill! : path.basename(target.abs);
}

export function isLocked(locked: string[] | undefined, name: string): boolean {
	return (locked ?? []).some((l) => l.toLowerCase() === name.toLowerCase());
}

export interface ProposalContext {
	existing: Proposal[];
	/** Files read during this review (normalized paths). Null skips read-before-propose (tests, re-checks). */
	readSet: Set<string> | null;
	locked?: string[];
}

export function normPath(p: string): string {
	return norm(p);
}

/**
 * Checks one proposal: allowed target, not locked, read during this review (replace and append),
 * replace text that occurs exactly once now (line endings matched to the file), creates only of a
 * new skills/<name>/SKILL.md, a new support file under an existing skill, or a new agent
 * definition. Sets the sensitive flags and the next id.
 */
export function checkProposal(roots: Roots, raw: unknown, ctx: ProposalContext): { proposal: Proposal } | { error: string } {
	const r = (raw ?? {}) as Record<string, unknown>;
	if (ctx.existing.length >= MAX_PROPOSALS) return { error: `the cap of ${MAX_PROPOSALS} proposals is reached` };
	const target = checkTarget(roots, r.target);
	if (!target.ok) return { error: target.reason };
	if (isLocked(ctx.locked, lockName(target))) return { error: `${lockName(target)} is locked by the user; do not retry, put the suggestion in your reply` };
	const op = r.op === "replace" || r.op === "append" || r.op === "create" ? r.op : null;
	if (!op) return { error: "op must be replace, append or create" };
	let newText = str(r.new, MAX_TEXT + 1);
	let oldText = op === "replace" ? str(r.old, MAX_TEXT + 1) : "";
	if (!newText.trim() || newText.length > MAX_TEXT || oldText.length > MAX_TEXT) return { error: "new text is empty or too long" };
	const exists = fs.existsSync(target.abs);
	if (exists && !fs.statSync(target.abs).isFile()) return { error: "target is not a file" };
	if (op === "create") {
		if (exists) return { error: "create: the file already exists; read it and propose a replace or append" };
		if (target.kind === "agents-md") return { error: "AGENTS.md is never created" };
		if (target.kind === "skill") {
			const rel = path.relative(skillsRoot(roots), target.abs).split(path.sep);
			const newSkill = rel.length === 2 && rel[1] === "SKILL.md" && !fs.existsSync(path.dirname(target.abs));
			const supportFile = rel.length >= 3 && ["references", "templates", "scripts"].includes(rel[1]) && fs.existsSync(path.join(skillsRoot(roots), rel[0], "SKILL.md"));
			if (!newSkill && !supportFile) return { error: "create: a new skill is <skills>/<name>/SKILL.md in a new folder; a support file goes under an existing skill's references/, templates/ or scripts/" };
		}
	} else {
		if (!exists) return { error: `${op}: the file does not exist` };
		if (ctx.readSet && !ctx.readSet.has(norm(target.abs))) {
			return { error: `read-before-propose: read ${target.abs} with the read tool during this review, then retry once` };
		}
		const current = fs.readFileSync(target.abs, "utf8");
		const eol = eolOf(current);
		newText = toEol(newText, eol);
		if (op === "replace") {
			if (!oldText) return { error: "replace: old text is empty" };
			if (occurrences(current, oldText) !== 1) oldText = toEol(oldText, eol);
			const n = occurrences(current, oldText);
			if (n !== 1) return { error: n === 0 ? "replace: old text is not in the file; copy it exactly from what read returned" : "replace: old text is in the file more than once; quote more of it" };
			if (oldText === newText) return { error: "replace: no change" };
		}
	}
	const key = rejectionKey({ target: target.abs, op, old: oldText, new: newText });
	if (ctx.existing.some((p) => rejectionKey(p) === key)) return { error: "duplicate of an earlier proposal in this review" };
	const evidence: Evidence[] = (Array.isArray(r.evidence) ? r.evidence : [])
		.slice(0, 3)
		.map((e) => {
			const o = (typeof e === "string" ? { quote: e } : (e ?? {})) as Record<string, unknown>;
			const source = str(o.source, 120).trim();
			return { quote: str(o.quote, MAX_QUOTE).trim(), source, ...(ANCHOR_RE.test(source) ? { anchor: source } : {}) };
		})
		.filter((e) => e.quote || e.source);
	return {
		proposal: {
			id: `P${ctx.existing.length + 1}`,
			target: target.abs,
			kind: target.kind,
			op,
			...(op === "replace" ? { old: oldText } : {}),
			new: newText,
			why: str(r.why, 300).trim() || "(no reason given)",
			category: str(r.category, 40).trim(),
			evidence,
			sensitive: sensitiveReasons(op === "replace" ? oldText : "", newText),
		},
	};
}

/** checkProposal over a list, without read-before-propose. */
export function checkProposals(roots: Roots, raw: unknown[], locked?: string[]): { proposals: Proposal[]; rejected: { id: string; reason: string }[] } {
	const proposals: Proposal[] = [];
	const rejected: { id: string; reason: string }[] = [];
	for (const [i, item] of raw.entries()) {
		const res = checkProposal(roots, item, { existing: proposals, readSet: null, locked });
		if ("error" in res) rejected.push({ id: str((item as Record<string, unknown>)?.id, 20) || `#${i + 1}`, reason: res.error });
		else proposals.push(res.proposal);
	}
	return { proposals, rejected };
}

/** The chat anchor of the message a quote came from, so the page can jump to it. */
export function findAnchor(messages: { role?: string; content?: unknown; timestamp?: number }[], quote: string): string | null {
	const needle = quote.replace(/\s+/g, " ").trim().toLowerCase();
	if (needle.length < 8) return null;
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		if ((m.role !== "user" && m.role !== "custom" && m.role !== "assistant") || typeof m.timestamp !== "number") continue;
		if (textOf(m.content).replace(/\s+/g, " ").toLowerCase().includes(needle)) return `${m.role}:${m.timestamp}`;
	}
	return null;
}

// ---------- files ----------

export function sha256(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Write to a temp file beside the target, then rename over it. */
function writeAtomic(file: string, text: string): void {
	const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
	fs.writeFileSync(tmp, text, "utf8");
	try {
		fs.renameSync(tmp, file);
	} catch (e) {
		fs.rmSync(tmp, { force: true });
		throw e;
	}
}

function writeJson(file: string, value: unknown): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	writeAtomic(file, JSON.stringify(value, null, 2) + "\n");
}

export const AUDIT_ID_RE = /^\d{8}-\d{6}$/;

export function newAuditId(d = new Date()): string {
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export function proposalsPath(roots: Roots, auditId: string): string {
	return path.join(auditDir(roots), `proposals-${auditId}.json`);
}

export function writeAuditFile(roots: Roots, audit: AuditFile): string {
	const file = proposalsPath(roots, audit.auditId);
	writeJson(file, audit);
	return file;
}

export function readAuditFile(roots: Roots, auditId: string): AuditFile | null {
	if (!AUDIT_ID_RE.test(auditId)) return null;
	try {
		return JSON.parse(fs.readFileSync(proposalsPath(roots, auditId), "utf8")) as AuditFile;
	} catch {
		return null;
	}
}

export function readState(roots: Roots): AuditState {
	try {
		return JSON.parse(fs.readFileSync(path.join(auditDir(roots), "state.json"), "utf8")) as AuditState;
	} catch {
		return {};
	}
}

export function writeState(roots: Roots, state: AuditState): void {
	writeJson(path.join(auditDir(roots), "state.json"), state);
}

function journalDir(roots: Roots): string {
	return path.join(auditDir(roots), "journal");
}

function journalPath(roots: Roots, entryId: string): string {
	return path.join(journalDir(roots), `${entryId}.json`);
}

function readEntry(roots: Roots, entryId: string): JournalEntry | null {
	if (!/^\d{8}-\d{6}-[PA]\d{1,3}$/.test(entryId)) return null;
	try {
		return JSON.parse(fs.readFileSync(journalPath(roots, entryId), "utf8")) as JournalEntry;
	} catch {
		return null;
	}
}

export function listJournal(roots: Roots, auditId?: string): JournalEntry[] {
	let names: string[] = [];
	try {
		names = fs.readdirSync(journalDir(roots)).filter((f) => f.endsWith(".json"));
	} catch {
		return [];
	}
	return names
		.map((f) => readEntry(roots, f.slice(0, -5)))
		.filter((e): e is JournalEntry => !!e && (!auditId || e.auditId === auditId))
		.sort((a, b) => a.at.localeCompare(b.at) || a.entryId.localeCompare(b.entryId, undefined, { numeric: true }));
}

function moveSync(from: string, to: string): void {
	fs.mkdirSync(path.dirname(to), { recursive: true });
	try {
		fs.renameSync(from, to);
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e;
		fs.cpSync(from, to, { recursive: true });
		fs.rmSync(from, { recursive: true, force: true });
	}
}

/** What archive moves: the whole skill folder, or the one agent definition. */
function archiveSource(target: string, kind: "skill" | "agent"): string {
	return kind === "skill" ? path.dirname(target) : target;
}

export interface ApplyResult {
	applied: { id: string; entryId: string; target: string }[];
	skipped: { id: string; reason: string }[];
}

/**
 * Applies the ticked items of one audit. Each target is re-checked and re-read first: a replace
 * goes in only if its old text is still there exactly once, a create only if the file is still
 * missing. Every change is journaled (before content and hashes) before the file is written.
 */
export function applyAudit(roots: Roots, auditId: string, ids: string[], now = new Date()): ApplyResult | { error: string } {
	const audit = readAuditFile(roots, auditId);
	if (!audit) return { error: `no audit ${auditId}` };
	const result: ApplyResult = { applied: [], skipped: [] };
	const wanted = [...new Set(ids.map((i) => String(i).trim().toUpperCase()).filter(Boolean))];
	for (const id of wanted) {
		const skip = (reason: string) => result.skipped.push({ id, reason });
		const entryId = `${auditId}-${id}`;
		const prior = readEntry(roots, entryId);
		if (prior && !prior.undoneAt) {
			skip("already applied");
			continue;
		}
		const p = audit.proposals.find((x) => x.id === id);
		const a = audit.archive.find((x) => x.id === id);
		if (!p && !a) {
			skip("no such item in this audit");
			continue;
		}
		const target = checkTarget(roots, (p ?? a)!.target);
		if (!target.ok) {
			skip(target.reason);
			continue;
		}
		try {
			if (a) {
				if (target.kind !== a.kind) {
					skip("target kind changed");
					continue;
				}
				const from = archiveSource(target.abs, a.kind);
				if (!fs.existsSync(target.abs)) {
					skip("file is already gone");
					continue;
				}
				const sub = a.kind === "skill" ? path.join("skills", path.basename(from)) : path.join(norm(path.dirname(from)) === norm(path.join(roots.agentDir, "agents")) ? "agents" : "claude-agents", path.basename(from));
				const to = path.join(auditDir(roots), "archive", auditId, sub);
				if (fs.existsSync(to)) {
					skip("archive slot is taken");
					continue;
				}
				const before = fs.readFileSync(target.abs, "utf8");
				const entry: JournalEntry = { entryId, auditId, itemId: id, op: "archive", target: target.abs, at: now.toISOString(), beforeHash: sha256(before), afterHash: null, before, movedFrom: from, movedTo: to };
				writeJson(journalPath(roots, entryId), entry);
				try {
					moveSync(from, to);
				} catch (e) {
					fs.rmSync(journalPath(roots, entryId), { force: true });
					throw e;
				}
				result.applied.push({ id, entryId, target: target.abs });
				continue;
			}
			const prop = p!;
			let before: string | null = null;
			let after: string;
			const createdDirs: string[] = [];
			if (prop.op === "create") {
				if (fs.existsSync(target.abs)) {
					skip("file exists now");
					continue;
				}
				after = prop.new;
				for (let d = path.dirname(target.abs); !fs.existsSync(d); d = path.dirname(d)) createdDirs.unshift(d);
			} else {
				if (!fs.existsSync(target.abs) || !fs.statSync(target.abs).isFile()) {
					skip("file is gone");
					continue;
				}
				before = fs.readFileSync(target.abs, "utf8");
				if (prop.op === "replace") {
					const n = occurrences(before, prop.old ?? "");
					if (n !== 1) {
						skip(n === 0 ? "old text no longer matches" : "old text now occurs more than once");
						continue;
					}
					after = before.replace(prop.old!, () => prop.new);
				} else {
					const eol = eolOf(before);
					after = before + (before === "" || before.endsWith("\n") ? "" : eol) + prop.new + (prop.new.endsWith("\n") ? "" : eol);
				}
			}
			const entry: JournalEntry = { entryId, auditId, itemId: id, op: prop.op, target: target.abs, at: now.toISOString(), beforeHash: before === null ? null : sha256(before), afterHash: sha256(after), before, ...(createdDirs.length ? { createdDirs } : {}) };
			writeJson(journalPath(roots, entryId), entry);
			try {
				if (createdDirs.length) fs.mkdirSync(createdDirs[createdDirs.length - 1], { recursive: true });
				writeAtomic(target.abs, after);
			} catch (e) {
				fs.rmSync(journalPath(roots, entryId), { force: true });
				throw e;
			}
			result.applied.push({ id, entryId, target: target.abs });
		} catch (e) {
			skip(`failed: ${(e as Error).message}`);
		}
	}
	return result;
}

export interface UndoResult {
	undone: { entryId: string; target: string }[];
	skipped: { entryId: string; reason: string }[];
}

/**
 * Restores from the journal: an audit id undoes all its live entries, newest first; an entry id
 * (<auditId>-P3) undoes one. A file changed since the apply is left alone.
 */
export function undo(roots: Roots, id: string, now = new Date()): UndoResult | { error: string } {
	const entries = AUDIT_ID_RE.test(id) ? listJournal(roots, id).filter((e) => !e.undoneAt).reverse() : [readEntry(roots, id)].filter((e): e is JournalEntry => !!e);
	if (entries.length === 0) return { error: `nothing to undo for ${id}` };
	const result: UndoResult = { undone: [], skipped: [] };
	for (const e of entries) {
		const skip = (reason: string) => result.skipped.push({ entryId: e.entryId, reason });
		if (e.undoneAt) {
			skip("already undone");
			continue;
		}
		const target = checkTarget(roots, e.target);
		if (!target.ok) {
			skip(target.reason);
			continue;
		}
		try {
			if (e.op === "archive") {
				const kind = target.kind === "skill" || target.kind === "agent" ? target.kind : null;
				if (!kind || !e.movedFrom || norm(e.movedFrom) !== norm(archiveSource(target.abs, kind)) || !e.movedTo || !isInside(e.movedTo, path.join(auditDir(roots), "archive"))) {
					skip("journal entry does not match its target");
					continue;
				}
				if (!fs.existsSync(e.movedTo)) {
					skip("archived copy is missing");
					continue;
				}
				if (fs.existsSync(e.movedFrom)) {
					skip("something new is in its place");
					continue;
				}
				moveSync(e.movedTo, e.movedFrom);
			} else {
				const current = fs.existsSync(target.abs) ? fs.readFileSync(target.abs, "utf8") : null;
				if (current === null || sha256(current) !== e.afterHash) {
					skip("file changed since the apply; restore it by hand from the journal");
					continue;
				}
				if (e.before === null) {
					fs.rmSync(target.abs);
					for (const d of [...(e.createdDirs ?? [])].reverse()) {
						try {
							fs.rmdirSync(d);
						} catch {
							// not empty or gone; leave it
						}
					}
				} else {
					writeAtomic(target.abs, e.before);
				}
			}
			writeJson(journalPath(roots, e.entryId), { ...e, undoneAt: now.toISOString() });
			result.undone.push({ entryId: e.entryId, target: e.target });
		} catch (err) {
			skip(`failed: ${(err as Error).message}`);
		}
	}
	return result;
}

// ---------- the approval page ----------

function esc(s: string): string {
	return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function shortPath(roots: Roots, p: string): string {
	for (const [root, label] of [
		[roots.claudeDir, "~/.claude"],
		[roots.agentDir, "<agentDir>"],
	] as const) {
		if (isInside(p, root)) return `${label}/${path.relative(root, p).split(path.sep).join("/")}`;
	}
	return p;
}

const PAGE_CSS = `
.item{border:1px solid var(--line);border-radius:var(--radius,6px);padding:8px 10px;margin:0 0 10px}
.item label{display:flex;gap:8px;align-items:baseline;font-weight:600;cursor:pointer}
.target{font-family:var(--mono,monospace);font-size:.9em;color:var(--muted)}
.why{margin:4px 0}
pre{white-space:pre-wrap;word-break:break-word;margin:4px 0;padding:6px 8px;border-radius:4px;font-family:var(--mono,monospace);font-size:.85em;max-height:18em;overflow:auto}
pre.del{background:color-mix(in srgb,var(--bad) 14%,transparent)}
pre.add{background:color-mix(in srgb,var(--ok) 14%,transparent)}
.cap{font-size:.8em;color:var(--muted);margin-top:6px}
blockquote{margin:4px 0;padding:2px 8px;border-left:3px solid var(--line);color:var(--muted)}
.sens{color:var(--bad);border:1px solid currentColor;border-radius:9px;padding:0 7px;font-size:.8em;font-weight:600}
textarea{width:100%;min-height:4em;box-sizing:border-box}
h3{margin:14px 0 6px}
`;

function renderProposal(roots: Roots, p: Proposal): string {
	const diff =
		p.op === "replace"
			? `<div class="cap">Before</div><pre class="del">${esc(p.old ?? "")}</pre><div class="cap">After</div><pre class="add">${esc(p.new)}</pre>`
			: `<div class="cap">${p.op === "append" ? "Added at the end" : "New file"}</div><pre class="add">${esc(p.new)}</pre>`;
	const evidence = p.evidence
		.map((e) => {
			const src = e.anchor ? `<a href="#" data-anchor="${esc(e.anchor)}">jump to chat</a>` : esc(e.source);
			return `<blockquote>${esc(e.quote)}<div class="cap">${src}</div></blockquote>`;
		})
		.join("");
	const sens = p.sensitive.length ? ` <span class="sens">sensitive: ${esc(p.sensitive.join(", "))}</span>` : "";
	const again = p.rejectedBefore ? `<div class="cap">You left this same change unticked on ${esc(p.rejectedBefore.slice(0, 10))}.</div>` : "";
	return `<div class="item${p.sensitive.length ? " sensitive" : ""}"><label><input type="checkbox" name="apply" value="${p.id}"> ${p.id} <span class="target">${esc(shortPath(roots, p.target))}</span>${sens}</label><div class="why">${esc(p.why)}</div>${again}${diff}${evidence}</div>`;
}

function renderArchive(roots: Roots, a: ArchiveItem): string {
	const sens = a.sensitive.length ? ` <span class="sens">sensitive: ${esc(a.sensitive.join(", "))}</span>` : "";
	const used = a.lastUsed ? `last used ${a.lastUsed.slice(0, 10)}` : `no use in ${ARCHIVE_DAYS} days`;
	return `<div class="item"><label><input type="checkbox" name="apply" value="${a.id}"> ${a.id} archive? <span class="target">${esc(shortPath(roots, a.kind === "skill" ? path.dirname(a.target) : a.target))}</span>${sens}</label><div class="why">${esc(used)}. Archive moves it to &lt;agentDir&gt;/skill-audit/archive/; undo brings it back.</div></div>`;
}

/** The ids the user ticked, from the page's submitted answer: apply is a string for one tick, an array for several, absent for none. */
export function tickedFromAnswer(answer: string): string[] | null {
	try {
		const v = JSON.parse(answer);
		if (!v || typeof v !== "object") return null;
		return ([] as unknown[]).concat(v.apply ?? []).filter((x): x is string => typeof x === "string").map((x) => x.trim().toUpperCase());
	} catch {
		return null;
	}
}

export function pageId(auditId: string): string {
	return `skill-audit-${auditId}`;
}

export function headline(audit: AuditFile): string {
	const n = audit.proposals.length;
	const tail = audit.archive.length ? `, ${audit.archive.length} archive?` : "";
	return `Skill audit: ${n} proposed update${n === 1 ? "" : "s"}${tail}`;
}

/** Nothing is pre-ticked: The user ticks what goes in. Sensitive items carry a red flag. */
export function renderPage(roots: Roots, audit: AuditFile): { id: string; title: string; html: string; headline: string } {
	const proposals = audit.proposals.map((p) => renderProposal(roots, p)).join("");
	const archive = audit.archive.length ? `<h3>Unused for ${ARCHIVE_DAYS} days</h3>${audit.archive.map((a) => renderArchive(roots, a)).join("")}` : "";
	const stale = audit.stale?.length
		? `<h3>Stale (no use in ${STALE_DAYS} days)</h3><p class="cap">For information; offered for archive after ${ARCHIVE_DAYS} days.</p><ul>${audit.stale.map((x) => `<li><span class="target">${esc(shortPath(roots, x.kind === "skill" ? path.dirname(x.target) : x.target))}</span>${x.lastUsed ? ` (last used ${esc(x.lastUsed.slice(0, 10))})` : ""}</li>`).join("")}</ul>`
		: "";
	const html = `<style>${PAGE_CSS}</style>
<p>Audit <b>${esc(audit.auditId)}</b> of ${esc(audit.since.slice(0, 16).replace("T", " "))} to ${esc(audit.until.slice(0, 16).replace("T", " "))}. Tick what should be written. Unticked items are dropped; each change can be undone.</p>
<form>
<input type="hidden" name="auditId" value="${esc(audit.auditId)}">
${proposals ? `<h3>Proposed updates</h3>${proposals}` : "<p>No proposed updates.</p>"}
${archive}
${stale}
<h3>Notes</h3>
<textarea name="notes" placeholder="Anything to change or follow up"></textarea>
<p><button type="submit">Apply ticked items</button></p>
</form>
<script>
document.addEventListener("click", function (ev) {
	var a = ev.target && ev.target.closest ? ev.target.closest("a[data-anchor]") : null;
	if (!a) return;
	ev.preventDefault();
	if (window.workhub && window.workhub.jump) window.workhub.jump(a.getAttribute("data-anchor"));
});
</script>`;
	return { id: pageId(audit.auditId), title: `Skill audit ${audit.auditId}`, html, headline: headline(audit) };
}

// ---------- transcript helpers ----------

async function forEachLine(file: string, fn: (line: string) => void): Promise<void> {
	const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
	for await (const line of rl) fn(line);
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((c) => c && c.type === "text" && typeof c.text === "string")
		.map((c) => c.text)
		.join("\n");
}

const SYSTEM_LINE_RE = /"role":\s*"system"/;

// ---------- use scan and curator ----------

export function usageKey(roots: Roots, target: string, kind: "skill" | "agent"): string {
	return kind === "skill" ? `skill:${path.basename(path.dirname(target)).toLowerCase()}` : `agent:${path.basename(target, ".md").toLowerCase()}`;
}

/**
 * Finds the last time each skill or agent was used in transcripts: a skill's folder path or
 * /skill:<name> anywhere on a line, an agent's name as a dispatch argument or run record.
 * Only entries in [from, to) count; the result merges into lastUsed. System prompts are skipped:
 * they list every skill, so they would mark all of them used.
 */
export async function scanUsage(opts: { files: string[]; from: string; to: string; skills: string[]; agents: string[]; lastUsed: Record<string, string> }): Promise<{ lastUsed: Record<string, string>; earliest: string | null }> {
	const fromMs = Date.parse(opts.from);
	const toMs = Date.parse(opts.to);
	const probes: { key: string; needles: string[] }[] = [
		...opts.skills.map((n) => ({ key: `skill:${n.toLowerCase()}`, needles: [`skills/${n.toLowerCase()}/`, `/skill:${n.toLowerCase()}`] })),
		...opts.agents.map((n) => ({ key: `agent:${n.toLowerCase()}`, needles: [`"agent":"${n.toLowerCase()}"`, `"agent": "${n.toLowerCase()}"`, `agents/${n.toLowerCase()}.md`] })),
	];
	const lastUsed = { ...opts.lastUsed };
	let earliest: string | null = null;
	const note = (key: string, iso: string) => {
		if (!lastUsed[key] || lastUsed[key] < iso) lastUsed[key] = iso;
	};
	for (const file of opts.files) {
		let st: fs.Stats;
		try {
			st = fs.statSync(file);
		} catch {
			continue;
		}
		if (st.mtimeMs < fromMs) continue;
		const fallback = new Date(st.mtimeMs).toISOString();
		await forEachLine(file, (line) => {
			if (SYSTEM_LINE_RE.test(line)) return;
			const m = /"(?:timestamp|startedAt)":\s*"([^"]+)"/.exec(line);
			const iso = m && !Number.isNaN(Date.parse(m[1])) ? new Date(m[1]).toISOString() : fallback;
			const t = Date.parse(iso);
			if (t < fromMs || t >= toMs) return;
			if (!earliest || iso < earliest) earliest = iso;
			const flat = line.toLowerCase().replace(/\\\\/g, "/");
			for (const p of probes) if (p.needles.some((n) => flat.includes(n))) note(p.key, iso);
		});
	}
	return { lastUsed, earliest };
}

/**
 * The curator: skills and agent definitions with no use in STALE_DAYS are listed as stale, with
 * none in ARCHIVE_DAYS offered for archive. Only once the use scan covers that long, never for a
 * file changed inside the window (a new skill has had no chance yet), never for a locked one.
 */
export function curate(roots: Roots, usage: { coverageFrom?: string; lastUsed: Record<string, string> }, locked: string[] = [], now = new Date()): { stale: StaleItem[]; archive: ArchiveItem[] } {
	const staleCut = now.getTime() - STALE_DAYS * DAY_MS;
	const archiveCut = now.getTime() - ARCHIVE_DAYS * DAY_MS;
	const out: { stale: StaleItem[]; archive: ArchiveItem[] } = { stale: [], archive: [] };
	if (!usage.coverageFrom || Date.parse(usage.coverageFrom) > staleCut) return out;
	const archiveCovered = Date.parse(usage.coverageFrom) <= archiveCut;
	const { skills, agents } = listTargets(roots);
	for (const [kind, files] of [
		["skill", skills],
		["agent", agents],
	] as const) {
		for (const target of files) {
			const checked = checkTarget(roots, target);
			if (!checked.ok || isLocked(locked, lockName(checked))) continue;
			const last = usage.lastUsed[usageKey(roots, target, kind)] ?? null;
			const lastMs = last ? Date.parse(last) : 0;
			if (lastMs >= staleCut) continue;
			try {
				const mtime = fs.statSync(target).mtimeMs;
				if (mtime >= staleCut) continue;
				if (archiveCovered && lastMs < archiveCut && mtime < archiveCut) {
					const text = fs.readFileSync(target, "utf8");
					const sensitive = /approv|the user's ok|safeguard|gate/i.test(text) ? ["holds approval rules"] : [];
					out.archive.push({ id: `A${out.archive.length + 1}`, target, kind, lastUsed: last, sensitive });
				} else {
					out.stale.push({ target, kind, lastUsed: last });
				}
			} catch {
				// unreadable; skip
			}
		}
	}
	return out;
}
