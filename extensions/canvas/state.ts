import { DatabaseSync, type StatementSync } from "node:sqlite";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { agentDir, readAgents, type AgentInfo } from "./agents.ts";
import { IMAGE_SRC_RE } from "./images.ts";

export const CARD_STATES = ["running", "waiting-review", "waiting-user", "blocked", "landed", "done"] as const;
export type CardState = (typeof CARD_STATES)[number];

export interface CardPr {
	repo?: string;
	id?: string;
	url?: string;
	reviewer?: string;
}

export interface CardLink {
	label: string;
	url: string;
}

/** A note left by the user or a reply added by the chief of staff via canvas_thread_reply. */
export interface ThreadEntry {
	t: string;
	who: "user" | "lead";
	text: string;
	/** Session name of the running lead a card note was delivered to directly, when that happened instead of going to the chief of staff. */
	sentTo?: string;
}

/** An image shown on a card; src is the hub's own /images/<sha256>.<ext> route (see images.ts). */
export interface CardImage {
	src: string;
	caption: string;
}

export interface Card {
	id: string;
	title: string;
	state: CardState;
	status: string;
	pr: CardPr | null;
	updatedAt: string;
	detail: string;
	links: CardLink[];
	buttons: string[];
	lead?: string;
	thread: ThreadEntry[];
	images: CardImage[];
}

export interface Todo {
	id: string;
	text: string;
	kind: "todo" | "decision";
	options: string[];
	state: "open" | "done" | "answered";
	answer: string | null;
	/** Who acts on this. Decisions are always "user"; "cos" marks a todo the chief of staff is watching, not something the user must do. */
	owner: "user" | "cos";
	createdAt: string;
	updatedAt: string;
	cardIds: string[];
	thread: ThreadEntry[];
	/** The page this to-do is about; null when none. */
	pageId: string | null;
	/** Chat message anchor "<role>:<epoch ms>" of the message that was current when the to-do was created; null when unknown. */
	sourceMessageId: string | null;
	/** The lead/background run whose report_up or result was being handled at creation; null when none. */
	agentSession: { name: string; id?: string } | null;
}

export const PAGE_KINDS = ["sheet", "report"] as const;
export type PageKind = (typeof PAGE_KINDS)[number];

/** Agent-written HTML shown in a sandboxed frame. The html itself stays out of snapshots (see StateStore.pageHtml); answer is the submitted JSON text. */
export interface Page {
	id: string;
	title: string;
	kind: PageKind;
	cardId: string | null;
	createdAt: string;
	updatedAt: string;
	answeredAt: string | null;
	answer: string | null;
}

export interface FeedEntry {
	t: string;
	ticket: string | null;
	text: string;
}

export interface Lab {
	owner: string;
	baseline: string;
	notes: string;
	updatedAt: string | null;
}

export const SKETCH_FORMATS = ["markdown", "html", "svg"] as const;
export type SketchFormat = (typeof SKETCH_FORMATS)[number];

/** One freeform drawing surface. Content is raw (unsanitized) text; sanitizing for html/svg happens at render time. */
export interface SketchSheet {
	name: string;
	format: SketchFormat;
	content: string;
	updatedAt: string;
}

/** One row from the card's history timeline (see StateStore.cardHistory). */
export interface HistoryEvent {
	t: string;
	kind: string;
	who: string | null;
	todo: string | null;
	text: string;
}

/** Filter for StateStore.queryEvents. All fields optional; omitted fields are unfiltered. */
export interface EventQuery {
	card?: string | null;
	/** ISO timestamp; only events at or after this time are returned. */
	sinceIso?: string | null;
	kind?: string | null;
	/** Case-sensitive substring match against the event text. */
	text?: string | null;
	limit?: number;
}

/** One row from StateStore.queryEvents, across any card. */
export interface QueriedEvent {
	t: string;
	card: string | null;
	kind: string;
	text: string;
}

export interface EventQueryResult {
	events: QueriedEvent[];
	total: number;
}

export interface Snapshot {
	rev: number;
	serverTime: string;
	openCount: number;
	/** Open decisions plus open user-owned todos: what the user must act on, a subset of openCount. */
	needsCount: number;
	workstreams: Card[];
	todos: Todo[];
	feed: FeedEntry[];
	lab: Lab;
	sketches: SketchSheet[];
	/** Page metadata, oldest first; html is fetched separately. */
	pages: Page[];
	/** Live subagent runs (see agents.ts). Computed fresh on every snapshot(), never persisted. */
	agents: AgentInfo[];
	/**
	 * Subscription usage windows (5h, week) read from extensions/subscription-footer's shared
	 * registry (Symbol.for("pi.usage-limits")), same no-import pattern as budget-guard. Computed
	 * fresh on every snapshot(), never persisted. Omitted entirely when the registry isn't loaded
	 * or has no reading yet, so the UI hides the meters.
	 */
	usage?: UsageWindowSnapshot[];
}

export interface UsageWindowSnapshot {
	label: string;
	percent: number;
	resetsAt: string | null;
}

export type CanvasEvent =
	| { kind: "decision"; todoId: string; text: string; answer: string; other: boolean; cardIds: string[] }
	| { kind: "done"; todoId: string; text: string }
	| { kind: "reopened"; todoId: string; text: string }
	| { kind: "button"; label: string; cardId: string; cardTitle: string }
	| { kind: "note_card"; cardId: string; cardTitle: string; text: string }
	| { kind: "note_card_to_lead"; cardId: string; cardTitle: string; text: string; leadSessionName: string }
	| { kind: "note_todo"; todoId: string; todoText: string; text: string }
	| { kind: "edited_todo"; todoId: string; oldText: string; newText: string }
	| { kind: "page_answered"; pageId: string; title: string; answer: string; todoIds: string[]; cardId: string | null };

export type ActionResult = { ok: true; event: CanvasEvent | null } | { ok: false; status: 400 | 404 | 409 | 413 };

export interface CardInput {
	id?: unknown;
	title?: unknown;
	state?: unknown;
	status?: unknown;
	pr?: unknown;
	detail?: unknown;
	links?: unknown;
	buttons?: unknown;
	lead?: unknown;
}

export interface StoreOptions {
	/** Workstreams.md imported into card history (never cards) on first run. undefined = env PI_CANVAS_SEED; null = none. */
	seedPath?: string | null;
	/** state.json imported once on first run (cards/todos/feed/lab/sketches). undefined = env PI_CANVAS_IMPORT_STATE or <dir>/state.json; null = none. */
	importStatePath?: string | null;
	/** Where to (re)generate a workstreams.md mirror of the cards table. undefined = env PI_CANVAS_WORKSTREAMS; null = never written. */
	workstreamsPath?: string | null;
	onChange?: (snapshot: Snapshot) => void;
}

export interface StateStore {
	dir: string;
	snapshot(): Snapshot;
	/** Re-reads subagent run records; true when the agents list changed. Poll-only (not cheap). */
	refreshAgents(): boolean;
	/** Re-reads the cached usage-limits reading; true when it changed. Poll-only, like refreshAgents. */
	refreshUsage(): boolean;
	subscribe(fn: (snapshot: Snapshot) => void): () => void;
	upsertCard(input: CardInput): Card | null;
	/** Attaches an image (src must match the /images route) to a card; null when no such card or a bad src. Same src updates the caption and moves it last. */
	addCardImage(cardId: unknown, src: unknown, caption: unknown): Card | null;
	removeCard(id: string): boolean;
	/** Removes cards in state "done" whose last update is older than maxAgeMs. Returns the removed ids. */
	pruneDone(maxAgeMs: number, nowMs?: number): string[];
	addTodo(input: {
		text: unknown;
		kind?: unknown;
		options?: unknown;
		cardIds?: unknown;
		owner?: unknown;
		pageId?: unknown;
		sourceMessageId?: unknown;
		agentSession?: unknown;
	}): Todo | null;
	updateTodo(id: string, patch: { text?: unknown; state?: unknown; cardIds?: unknown; owner?: unknown }): Todo | null;
	/** Creates the page (auto id p<N> when none) or updates it. New html re-opens it: the answer is cleared and to-dos the answer closed reopen. */
	pageUpsert(input: { id?: unknown; title?: unknown; html?: unknown; kind?: unknown; cardId?: unknown }): Page | { error: string };
	/** Removes the page and unlinks its to-dos. False when no such page. */
	pageDelete(id: unknown): boolean;
	pageHtml(id: unknown): string | null;
	pageGet(id: unknown): Page | null;
	postFeed(text: unknown, ticket?: unknown): boolean;
	setLab(patch: { owner?: unknown; baseline?: unknown; notes?: unknown }): Lab;
	addThreadReply(target: unknown, id: unknown, text: unknown): boolean;
	/**
	 * Records a cross-cutting timeline event for a card (dispatch/steer/report_up/result) from
	 * outside canvas's own actions. Used by extensions/subagent via the Symbol.for("pi.canvas")
	 * registry so it works whether or not a board client is open. Best-effort: bad input is dropped
	 * silently, text is capped at 2000 chars.
	 */
	addEvent(card: unknown, kind: unknown, text: unknown): void;
	sketchSet(sheet: unknown, content: unknown, format: unknown): SketchSheet | null;
	sketchAppend(sheet: unknown, content: unknown, format: unknown): SketchSheet | null;
	/** Appends an image to a sheet in a form its format can show. svg sheets cannot hold images. */
	sketchAddImage(sheet: unknown, src: unknown, caption: unknown): { ok: true; sheet: SketchSheet } | { ok: false; error: string };
	sketchClear(sheet: unknown): boolean;
	/** Removes the sheet entirely (memory and SQLite). False when no such sheet. */
	sketchDelete(sheet: unknown): boolean;
	/** Most actions resolve synchronously; a card note that goes to the card's running lead awaits the steer round-trip first. */
	applyAction(action: unknown): ActionResult | Promise<ActionResult>;
	/** Newest-first on disk, returned oldest-first. limit defaults to 200, capped at 500. */
	cardHistory(id: unknown, limit?: number): HistoryEvent[];
	/** Read-only cross-card event search, newest first. limit defaults to 50, capped at 500. Backs canvas_history. */
	queryEvents(filter: EventQuery): EventQueryResult;
	/** Writes a consistent copy of the database to destPath via VACUUM INTO. Returns false on failure; never throws. */
	backupTo(destPath: string): boolean;
	/** Closes the sqlite handle (session_shutdown, and tests so Windows releases the file). */
	close(): void;
}

const MAX_FEED = 300;
const MAX_TODOS = 500;
const MAX_THREAD = 50;
const MAX_SKETCH_BYTES = 200 * 1024;
const MAX_SKETCHES = 50;
const MAX_PAGES = 200;
const MAX_PAGE_HTML_BYTES = 256 * 1024;
const MAX_PAGE_ANSWER_BYTES = 32 * 1024;
const PAGE_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

// No import either way (see extensions/budget-guard for the same pattern): extensions/subagent
// registers this key only at depth 0, the same place steer_subagent lives, so a card note can
// reach a running lead through the exact mechanism steer_subagent uses without canvas importing
// subagent's process-spawning internals.
const WORKHUB_SUBAGENT_KEY = Symbol.for("workhub.subagent");
interface WorkhubSubagentRegistry {
	steer(sessionName: string, message: string): Promise<{ ok: boolean; reason?: string }>;
}

/** Best-effort steer through the registry; resolves { ok: false } rather than throwing when the registry is absent or misbehaves. */
async function steerLead(sessionName: string, message: string): Promise<{ ok: boolean; reason?: string }> {
	const registry = (globalThis as any)[WORKHUB_SUBAGENT_KEY] as WorkhubSubagentRegistry | undefined;
	if (!registry || typeof registry.steer !== "function") return { ok: false, reason: "subagent extension not loaded" };
	try {
		return await registry.steer(sessionName, message);
	} catch (err) {
		return { ok: false, reason: err instanceof Error ? err.message : String(err) };
	}
}

// No import either way (see extensions/budget-guard for the same pattern): subscription-footer
// registers this key only when it is loaded, so canvas works fine without it.
const USAGE_LIMITS_KEY = Symbol.for("pi.usage-limits");
interface RegistryUsageWindow {
	utilization: number;
	resetsAt: string | null;
}
interface RegistryUsageSnapshot {
	fiveHour: RegistryUsageWindow | null;
	sevenDay: RegistryUsageWindow | null;
}
interface UsageLimitsRegistry {
	get(): RegistryUsageSnapshot;
}

function toUsageWindow(label: string, w: RegistryUsageWindow | null | undefined): UsageWindowSnapshot | null {
	if (!w || typeof w.utilization !== "number" || !Number.isFinite(w.utilization)) return null;
	return { label, percent: Math.max(0, Math.min(100, w.utilization)), resetsAt: typeof w.resetsAt === "string" ? w.resetsAt : null };
}

/** Best-effort read of the shared usage-limits registry; undefined when it isn't loaded or has no reading yet. */
function readUsageWindows(): UsageWindowSnapshot[] | undefined {
	const registry = (globalThis as any)[USAGE_LIMITS_KEY] as UsageLimitsRegistry | undefined;
	if (!registry || typeof registry.get !== "function") return undefined;
	let snap: RegistryUsageSnapshot;
	try {
		snap = registry.get();
	} catch {
		return undefined;
	}
	if (!snap) return undefined;
	const windows: UsageWindowSnapshot[] = [];
	const fiveHour = toUsageWindow("5h", snap.fiveHour);
	if (fiveHour) windows.push(fiveHour);
	const sevenDay = toUsageWindow("week", snap.sevenDay);
	if (sevenDay) windows.push(sevenDay);
	return windows.length > 0 ? windows : undefined;
}

export function defaultCanvasDir(): string {
	const fromEnv = process.env.PI_CANVAS_DIR;
	if (fromEnv && fromEnv.trim()) return fromEnv;
	return path.join(agentDir(), "canvas");
}

/** undefined (option omitted) falls back to the env var; null (option explicitly set) means "none". */
function resolvePathOption(option: string | null | undefined, envVar: string, fallback: string | null): string | null {
	if (option !== undefined) return option;
	const fromEnv = process.env[envVar];
	if (fromEnv && fromEnv.trim()) return fromEnv;
	return fallback;
}

// ---------- sanitizers ----------

function asString(v: unknown): string | undefined {
	if (typeof v === "string") return v;
	if (typeof v === "number" && Number.isFinite(v)) return String(v);
	return undefined;
}

/** Single-line text: control characters and whitespace runs collapse to one space. */
function cleanLine(v: unknown, max: number): string {
	const s = asString(v);
	if (s === undefined) return "";
	return s
		.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, max);
}

/** Multi-line text: keeps \n and \t, drops other control characters. */
function cleanText(v: unknown, max: number): string {
	const s = asString(v);
	if (s === undefined) return "";
	return s
		.replace(/\r\n?/g, "\n")
		.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029]/g, "")
		.trim()
		.slice(0, max);
}

function cleanUrl(v: unknown): string {
	const s = asString(v);
	if (s === undefined) return "";
	try {
		const u = new URL(s.trim());
		if (u.protocol !== "http:" && u.protocol !== "https:") return "";
		return u.href.slice(0, 2000);
	} catch {
		return "";
	}
}

function cleanThread(v: unknown): ThreadEntry[] {
	if (!Array.isArray(v)) return [];
	const out: ThreadEntry[] = [];
	for (const item of v) {
		if (!isObject(item)) continue;
		const text = cleanLine(item.text, 1000);
		if (!text) continue;
		out.push({ t: isIso(item.t) ? item.t : new Date().toISOString(), who: item.who === "lead" ? "lead" : "user", text });
	}
	return out.slice(-MAX_THREAD);
}

function cleanStringList(v: unknown, maxLen: number, maxCount: number): string[] {
	if (!Array.isArray(v)) return [];
	const out: string[] = [];
	for (const item of v) {
		const s = cleanLine(item, maxLen);
		if (s && !out.includes(s)) out.push(s);
		if (out.length >= maxCount) break;
	}
	return out;
}

function isCardState(v: unknown): v is CardState {
	return typeof v === "string" && (CARD_STATES as readonly string[]).includes(v);
}

function isIso(v: unknown): v is string {
	return typeof v === "string" && v.length < 40 && !Number.isNaN(Date.parse(v));
}

function isObject(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function mergePr(existing: CardPr | null, input: unknown): CardPr | null {
	if (input === null) return null;
	if (!isObject(input)) return existing;
	const pr: CardPr = { ...(existing ?? {}) };
	for (const key of ["repo", "id", "reviewer"] as const) {
		if (input[key] !== undefined) {
			const s = cleanLine(input[key], 100);
			if (s) pr[key] = s;
			else delete pr[key];
		}
	}
	if (input.url !== undefined) {
		const u = cleanUrl(input.url);
		if (u) pr.url = u;
		else delete pr.url;
	}
	return Object.keys(pr).length > 0 ? pr : null;
}

const MAX_CARD_IMAGES = 24;
const MAX_IMAGE_CAPTION = 200;

function cleanLinks(v: unknown): CardLink[] {
	if (!Array.isArray(v)) return [];
	const out: CardLink[] = [];
	for (const item of v) {
		if (!isObject(item)) continue;
		const url = cleanUrl(item.url);
		if (!url) continue;
		const label = cleanLine(item.label, 60) || url.slice(0, 60);
		out.push({ label, url });
		if (out.length >= 20) break;
	}
	return out;
}

function cleanPageId(v: unknown): string | null {
	return typeof v === "string" && PAGE_ID_RE.test(v) ? v : null;
}

function cleanSourceMessageId(v: unknown): string | null {
	return typeof v === "string" && /^(user|custom|assistant):\d{1,16}$/.test(v) ? v : null;
}

function cleanAgentSession(v: unknown): { name: string; id?: string } | null {
	if (!isObject(v)) return null;
	const name = cleanLine(v.name, 100);
	if (!name) return null;
	return typeof v.id === "string" && /^[A-Za-z0-9-]{8,100}$/.test(v.id) ? { name, id: v.id } : { name };
}

function cleanImages(v: unknown): CardImage[] {
	if (!Array.isArray(v)) return [];
	const out: CardImage[] = [];
	for (const item of v) {
		if (!isObject(item) || typeof item.src !== "string" || !IMAGE_SRC_RE.test(item.src)) continue;
		out.push({ src: item.src, caption: cleanLine(item.caption, MAX_IMAGE_CAPTION) });
	}
	return out.slice(-MAX_CARD_IMAGES);
}

function mergeCard(existing: Card | null, input: CardInput, now: string): Card | null {
	const id = cleanLine(input.id ?? existing?.id, 64);
	if (!id) return null;
	const card: Card = existing
		? { ...existing, links: [...existing.links], buttons: [...existing.buttons], pr: existing.pr ? { ...existing.pr } : null, thread: [...existing.thread], images: [...existing.images] }
		: { id, title: id, state: "running", status: "", pr: null, updatedAt: now, detail: "", links: [], buttons: [], thread: [], images: [] };
	if (input.title !== undefined) {
		const t = cleanLine(input.title, 200);
		if (t) card.title = t;
	}
	if (isCardState(input.state)) card.state = input.state;
	if (input.status !== undefined) card.status = cleanLine(input.status, 300);
	if (input.detail !== undefined) card.detail = cleanText(input.detail, 20000);
	if (input.pr !== undefined) card.pr = mergePr(card.pr, input.pr);
	if (input.links !== undefined) card.links = cleanLinks(input.links);
	if (input.buttons !== undefined) card.buttons = cleanStringList(input.buttons, 60, 8);
	if (input.lead !== undefined) {
		const lead = cleanLine(input.lead, 100);
		if (lead) card.lead = lead;
		else delete card.lead;
	}
	card.updatedAt = now;
	return card;
}

function cleanCardIds(v: unknown): string[] {
	return cleanStringList(v, 64, 20);
}

function isOwner(v: unknown): v is "user" | "cos" {
	return v === "user" || v === "cos";
}

// ---------- workstreams.md parsing (history import only; never creates cards) ----------

export interface SeedRow {
	ticket: string;
	lead: string;
	/** Raw state cell text, e.g. "needs the user" or "merged". */
	state: string;
	mappedState: CardState;
	lastUpdate: string;
}

function mapSeedState(cell: string): CardState {
	const s = cell.toLowerCase();
	if (/\bmerged\b/.test(s)) return "landed";
	if (/\b(done|landed|closed)\b/.test(s)) return "done";
	if (/\bblocked\b/.test(s)) return "blocked";
	if (/\buser\b/.test(s)) return "waiting-user";
	if (/\breview/.test(s)) return "waiting-review";
	return "running";
}

/** Best-effort parse of the `| Ticket | Lead session | State | Last update |` table. Never throws. Never creates cards; see createStore's seed import, which turns each row into one 'history' event. */
export function parseWorkstreamsMarkdown(text: string): SeedRow[] {
	const rows: SeedRow[] = [];
	try {
		for (const rawLine of text.split(/\r?\n/)) {
			try {
				const line = rawLine.trim();
				if (!line.startsWith("|")) continue;
				const inner = line.slice(1).replace(/\|\s*$/, "").trim();
				const cells = inner.split(" | ");
				if (cells.length < 3) continue;
				const ticket = cleanLine(cells[0].replace(/[`*]/g, ""), 64);
				if (!ticket || /^-+$/.test(ticket) || /^:?-+:?$/.test(ticket) || ticket.toLowerCase() === "ticket") continue;
				if (rows.some((r) => r.ticket === ticket)) continue;
				const lead = cleanLine(cells[1], 100);
				const stateCell = cleanLine(cells[2], 200);
				const lastUpdate = cleanLine(cells.slice(3).join(" | "), 2000);
				// Map the unclipped cell, as the old card seeding did, so the import can recognise its cards.
				rows.push({ ticket, lead, state: stateCell, mappedState: mapSeedState(cells[2]), lastUpdate });
			} catch {
				// malformed line: skip
			}
		}
	} catch {
		// never throw from seed
	}
	return rows;
}

// ---------- atomic file writes (workstreams.md mirror) ----------

function sleepSync(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function writeAtomic(file: string, content: string): void {
	const tmp = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, content, "utf8");
	for (let attempt = 0; ; attempt++) {
		try {
			fs.renameSync(tmp, file);
			return;
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code;
			const transient = code === "EPERM" || code === "EBUSY" || code === "EACCES";
			if (transient && attempt < 6) {
				sleepSync(20 * (attempt + 1));
				continue;
			}
			try {
				fs.unlinkSync(tmp);
			} catch {
				// ignore
			}
			throw err;
		}
	}
}

interface Data {
	rev: number;
	todoCounter: number;
	cards: Card[];
	todos: Todo[];
	feed: FeedEntry[];
	lab: Lab;
	sketches: SketchSheet[];
	pages: StoredPage[];
	pageCounter: number;
}

/** A page as held in memory and in sqlite: the snapshot's Page plus its html. */
interface StoredPage extends Page {
	html: string;
}

function emptyData(): Data {
	return {
		rev: 0,
		todoCounter: 0,
		cards: [],
		todos: [],
		feed: [],
		lab: { owner: "", baseline: "", notes: "", updatedAt: null },
		sketches: [],
		pages: [],
		pageCounter: 0,
	};
}

function pageMeta(page: StoredPage): Page {
	const { html: _html, ...meta } = page;
	return meta;
}

function isSketchFormat(v: unknown): v is SketchFormat {
	return typeof v === "string" && (SKETCH_FORMATS as readonly string[]).includes(v);
}

function clampSketchContent(s: string): string {
	// Byte length, not char length: a cap stated as "200 KB" should mean bytes on disk.
	const buf = Buffer.from(s, "utf8");
	if (buf.length <= MAX_SKETCH_BYTES) return s;
	return buf.subarray(0, MAX_SKETCH_BYTES).toString("utf8");
}

function cleanSheetName(v: unknown): string {
	return cleanLine(v, 64) || "main";
}

/** Parses a legacy state.json payload (the one-time import source). Unrelated to the sqlite schema. */
function normalizeLoaded(raw: Record<string, unknown>, now: string): Data {
	const data = emptyData();
	data.rev = typeof raw.rev === "number" && Number.isFinite(raw.rev) ? Math.max(0, Math.floor(raw.rev)) : 0;
	if (Array.isArray(raw.workstreams)) {
		for (const c of raw.workstreams) {
			if (!isObject(c)) continue;
			const card = mergeCard(null, c as CardInput, now);
			if (!card || data.cards.some((x) => x.id === card.id)) continue;
			if (isIso(c.updatedAt)) card.updatedAt = c.updatedAt;
			card.thread = cleanThread(c.thread);
			data.cards.push(card);
		}
	}
	if (Array.isArray(raw.todos)) {
		for (const t of raw.todos) {
			if (!isObject(t)) continue;
			const id = cleanLine(t.id, 20);
			const text = cleanLine(t.text, 500);
			if (!/^t\d+$/.test(id) || !text || data.todos.some((x) => x.id === id)) continue;
			const kind = t.kind === "decision" ? "decision" : "todo";
			const state = t.state === "done" || t.state === "answered" ? t.state : "open";
			data.todos.push({
				id,
				text,
				kind,
				options: kind === "decision" ? cleanStringList(t.options, 60, 6) : [],
				state,
				answer: typeof t.answer === "string" ? cleanLine(t.answer, 1000) : null,
				owner: kind === "decision" ? "user" : isOwner(t.owner) ? t.owner : "user",
				createdAt: isIso(t.createdAt) ? t.createdAt : now,
				updatedAt: isIso(t.updatedAt) ? t.updatedAt : now,
				cardIds: cleanCardIds(t.cardIds),
				thread: cleanThread(t.thread),
				pageId: null,
				sourceMessageId: null,
				agentSession: null,
			});
		}
	}
	if (Array.isArray(raw.feed)) {
		for (const f of raw.feed) {
			if (!isObject(f)) continue;
			const text = cleanLine(f.text, 500);
			if (!text) continue;
			const ticket = cleanLine(f.ticket, 64);
			data.feed.push({ t: isIso(f.t) ? f.t : now, ticket: ticket || null, text });
		}
		data.feed = data.feed.slice(-MAX_FEED);
	}
	if (isObject(raw.lab)) {
		data.lab = {
			owner: cleanLine(raw.lab.owner, 200),
			baseline: cleanLine(raw.lab.baseline, 200),
			notes: cleanText(raw.lab.notes, 2000),
			updatedAt: isIso(raw.lab.updatedAt) ? raw.lab.updatedAt : null,
		};
	}
	if (Array.isArray(raw.sketches)) {
		for (const s of raw.sketches) {
			if (!isObject(s)) continue;
			const name = cleanSheetName(s.name);
			if (data.sketches.some((x) => x.name === name)) continue;
			const format = isSketchFormat(s.format) ? s.format : "markdown";
			const content = clampSketchContent(cleanText(s.content, MAX_SKETCH_BYTES));
			data.sketches.push({ name, format, content, updatedAt: isIso(s.updatedAt) ? s.updatedAt : now });
			if (data.sketches.length >= MAX_SKETCHES) break;
		}
	}
	let maxId = typeof raw.todoCounter === "number" && Number.isFinite(raw.todoCounter) ? Math.floor(raw.todoCounter) : 0;
	for (const t of data.todos) maxId = Math.max(maxId, Number.parseInt(t.id.slice(1), 10));
	data.todoCounter = Math.max(0, maxId);
	return data;
}

function parseJsonSafe<T>(s: string | null | undefined, fallback: T): T {
	if (s == null) return fallback;
	try {
		return JSON.parse(s) as T;
	} catch {
		return fallback;
	}
}

// ---------- sqlite schema ----------

// SCHEMA_VERSION stays "1" on purpose: a version mismatch makes openDb move the live DB aside.
// New tables are added with IF NOT EXISTS instead (older code ignores them).
const SCHEMA_VERSION = "1";

const SCHEMA_SQL = `
PRAGMA journal_mode=WAL;
PRAGMA busy_timeout=2000;
PRAGMA foreign_keys=OFF;
CREATE TABLE IF NOT EXISTS cards (
	id TEXT PRIMARY KEY,
	pos INTEGER NOT NULL,
	title TEXT NOT NULL,
	state TEXT NOT NULL,
	status TEXT NOT NULL,
	pr TEXT,
	updated_at TEXT NOT NULL,
	detail TEXT NOT NULL,
	links TEXT NOT NULL,
	buttons TEXT NOT NULL,
	lead TEXT,
	thread TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS card_images (
	card_id TEXT PRIMARY KEY,
	images TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS todos (
	id TEXT PRIMARY KEY,
	seq INTEGER NOT NULL,
	text TEXT NOT NULL,
	kind TEXT NOT NULL,
	options TEXT NOT NULL,
	state TEXT NOT NULL,
	answer TEXT,
	owner TEXT NOT NULL,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	card_ids TEXT NOT NULL,
	thread TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	ts TEXT NOT NULL,
	card TEXT,
	todo TEXT,
	kind TEXT NOT NULL,
	who TEXT,
	text TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_card ON events(card, id);
CREATE INDEX IF NOT EXISTS idx_events_kind ON events(kind, id);
CREATE TABLE IF NOT EXISTS sketches (
	name TEXT PRIMARY KEY,
	pos INTEGER NOT NULL,
	format TEXT NOT NULL,
	content TEXT NOT NULL,
	updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS pages (
	id TEXT PRIMARY KEY,
	pos INTEGER NOT NULL,
	title TEXT NOT NULL,
	kind TEXT NOT NULL,
	html TEXT NOT NULL,
	card_id TEXT,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	answered_at TEXT,
	answer TEXT
);
CREATE TABLE IF NOT EXISTS lab (
	id INTEGER PRIMARY KEY CHECK(id=1),
	owner TEXT NOT NULL,
	baseline TEXT NOT NULL,
	notes TEXT NOT NULL,
	updated_at TEXT
);
CREATE TABLE IF NOT EXISTS meta (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL
);
`;

interface Stmts {
	upsertCard: StatementSync;
	deleteCard: StatementSync;
	upsertCardImages: StatementSync;
	deleteCardImages: StatementSync;
	upsertTodo: StatementSync;
	deleteTodo: StatementSync;
	upsertSketch: StatementSync;
	deleteSketch: StatementSync;
	upsertPage: StatementSync;
	deletePage: StatementSync;
	upsertLab: StatementSync;
	insertEvent: StatementSync;
	metaSet: StatementSync;
	metaGet: StatementSync;
	historyByCard: StatementSync;
	feedTail: StatementSync;
}

function prepareStatements(db: DatabaseSync): Stmts {
	return {
		upsertCard: db.prepare(
			`INSERT INTO cards (id, pos, title, state, status, pr, updated_at, detail, links, buttons, lead, thread)
			 VALUES (?, (SELECT COALESCE(MAX(pos), -1) + 1 FROM cards), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(id) DO UPDATE SET
				title = excluded.title, state = excluded.state, status = excluded.status, pr = excluded.pr,
				updated_at = excluded.updated_at, detail = excluded.detail, links = excluded.links,
				buttons = excluded.buttons, lead = excluded.lead, thread = excluded.thread`,
		),
		deleteCard: db.prepare(`DELETE FROM cards WHERE id = ?`),
		upsertCardImages: db.prepare(
			`INSERT INTO card_images (card_id, images) VALUES (?, ?) ON CONFLICT(card_id) DO UPDATE SET images = excluded.images`,
		),
		deleteCardImages: db.prepare(`DELETE FROM card_images WHERE card_id = ?`),
		upsertTodo: db.prepare(
			`INSERT INTO todos (id, seq, text, kind, options, state, answer, owner, created_at, updated_at, card_ids, thread, page_id, source_message_id, agent_session)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(id) DO UPDATE SET
				seq = excluded.seq, text = excluded.text, kind = excluded.kind, options = excluded.options,
				state = excluded.state, answer = excluded.answer, owner = excluded.owner,
				created_at = excluded.created_at, updated_at = excluded.updated_at, card_ids = excluded.card_ids, thread = excluded.thread,
				page_id = excluded.page_id,
				source_message_id = excluded.source_message_id, agent_session = excluded.agent_session`,
		),
		deleteTodo: db.prepare(`DELETE FROM todos WHERE id = ?`),
		upsertSketch: db.prepare(
			`INSERT INTO sketches (name, pos, format, content, updated_at)
			 VALUES (?, (SELECT COALESCE(MAX(pos), -1) + 1 FROM sketches), ?, ?, ?)
			 ON CONFLICT(name) DO UPDATE SET format = excluded.format, content = excluded.content, updated_at = excluded.updated_at`,
		),
		deleteSketch: db.prepare(`DELETE FROM sketches WHERE name = ?`),
		upsertPage: db.prepare(
			`INSERT INTO pages (id, pos, title, kind, html, card_id, created_at, updated_at, answered_at, answer)
			 VALUES (?, (SELECT COALESCE(MAX(pos), -1) + 1 FROM pages), ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(id) DO UPDATE SET
				title = excluded.title, kind = excluded.kind, html = excluded.html, card_id = excluded.card_id,
				updated_at = excluded.updated_at, answered_at = excluded.answered_at, answer = excluded.answer`,
		),
		deletePage: db.prepare(`DELETE FROM pages WHERE id = ?`),
		upsertLab: db.prepare(
			`INSERT INTO lab (id, owner, baseline, notes, updated_at) VALUES (1, ?, ?, ?, ?)
			 ON CONFLICT(id) DO UPDATE SET owner = excluded.owner, baseline = excluded.baseline, notes = excluded.notes, updated_at = excluded.updated_at`,
		),
		insertEvent: db.prepare(`INSERT INTO events (ts, card, todo, kind, who, text) VALUES (?, ?, ?, ?, ?, ?)`),
		metaSet: db.prepare(`INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`),
		metaGet: db.prepare(`SELECT value FROM meta WHERE key = ?`),
		historyByCard: db.prepare(`SELECT ts, kind, who, todo, text FROM events WHERE card = ? ORDER BY id DESC LIMIT ?`),
		feedTail: db.prepare(`SELECT ts, card, text FROM events WHERE kind = 'feed' ORDER BY id DESC LIMIT ?`),
	};
}

function seqOfTodoId(id: string): number {
	const n = Number.parseInt(id.slice(1), 10);
	return Number.isFinite(n) ? n : 0;
}

function loadFromDb(db: DatabaseSync, stmts: Stmts): Data {
	const data = emptyData();
	const cardRows = db.prepare(`SELECT * FROM cards ORDER BY pos ASC`).all() as Record<string, unknown>[];
	for (const row of cardRows) {
		const card: Card = {
			id: row.id as string,
			title: row.title as string,
			state: row.state as CardState,
			status: row.status as string,
			pr: parseJsonSafe(row.pr as string | null, null),
			updatedAt: row.updated_at as string,
			detail: row.detail as string,
			links: parseJsonSafe(row.links as string, []),
			buttons: parseJsonSafe(row.buttons as string, []),
			thread: parseJsonSafe(row.thread as string, []),
			images: [],
		};
		if (row.lead) card.lead = row.lead as string;
		data.cards.push(card);
	}
	for (const row of db.prepare(`SELECT card_id, images FROM card_images`).all() as Record<string, unknown>[]) {
		const card = data.cards.find((c) => c.id === row.card_id);
		if (card) card.images = cleanImages(parseJsonSafe(row.images as string, []));
	}
	const todoRows = db.prepare(`SELECT * FROM todos ORDER BY seq ASC`).all() as Record<string, unknown>[];
	for (const row of todoRows) {
		data.todos.push({
			id: row.id as string,
			text: row.text as string,
			kind: row.kind as Todo["kind"],
			options: parseJsonSafe(row.options as string, []),
			state: row.state as Todo["state"],
			answer: (row.answer as string | null) ?? null,
			owner: row.owner as Todo["owner"],
			createdAt: row.created_at as string,
			updatedAt: row.updated_at as string,
			cardIds: parseJsonSafe(row.card_ids as string, []),
			thread: parseJsonSafe(row.thread as string, []),
			pageId: (row.page_id as string | null) ?? null,
			sourceMessageId: (row.source_message_id as string | null) ?? null,
			agentSession: parseJsonSafe(row.agent_session as string | null, null),
		});
	}
	const feedRows = stmts.feedTail.all(MAX_FEED) as { ts: string; card: string | null; text: string }[];
	data.feed = feedRows.reverse().map((r) => ({ t: r.ts, ticket: r.card, text: r.text }));
	const sketchRows = db.prepare(`SELECT * FROM sketches ORDER BY pos ASC`).all() as Record<string, unknown>[];
	for (const row of sketchRows) {
		data.sketches.push({
			name: row.name as string,
			format: row.format as SketchFormat,
			content: row.content as string,
			updatedAt: row.updated_at as string,
		});
	}
	for (const row of db.prepare(`SELECT * FROM pages ORDER BY pos ASC`).all() as Record<string, unknown>[]) {
		data.pages.push({
			id: row.id as string,
			title: row.title as string,
			kind: row.kind === "sheet" ? "sheet" : "report",
			html: row.html as string,
			cardId: (row.card_id as string | null) ?? null,
			createdAt: row.created_at as string,
			updatedAt: row.updated_at as string,
			answeredAt: (row.answered_at as string | null) ?? null,
			answer: (row.answer as string | null) ?? null,
		});
	}
	const labRow = db.prepare(`SELECT * FROM lab WHERE id = 1`).get() as Record<string, unknown> | undefined;
	if (labRow) {
		data.lab = {
			owner: labRow.owner as string,
			baseline: labRow.baseline as string,
			notes: labRow.notes as string,
			updatedAt: (labRow.updated_at as string | null) ?? null,
		};
	}
	const revRow = stmts.metaGet.get("rev") as { value: string } | undefined;
	data.rev = revRow ? Number(revRow.value) || 0 : 0;
	const counterRow = stmts.metaGet.get("todo_counter") as { value: string } | undefined;
	data.todoCounter = counterRow ? Number(counterRow.value) || 0 : 0;
	for (const t of data.todos) data.todoCounter = Math.max(data.todoCounter, seqOfTodoId(t.id));
	const pageCounterRow = stmts.metaGet.get("page_counter") as { value: string } | undefined;
	data.pageCounter = pageCounterRow ? Number(pageCounterRow.value) || 0 : 0;
	return data;
}

export function createStore(dir: string, options: StoreOptions = {}): StateStore {
	fs.mkdirSync(dir, { recursive: true });
	const dbFile = path.join(dir, "canvas.sqlite");
	const listeners = new Set<(snapshot: Snapshot) => void>();
	if (options.onChange) listeners.add(options.onChange);

	let data = emptyData();
	const loadNow = new Date().toISOString();

	const dirtyCardIds = new Set<string>();
	const removedCardIds = new Set<string>();
	// card_images rows are keyed by card id and tracked apart from the cards row: a card removed
	// and re-created before the next persist must still lose its old images.
	const dirtyImageCardIds = new Set<string>();
	const removedImageCardIds = new Set<string>();
	const dirtyTodoIds = new Set<string>();
	const removedTodoIds = new Set<string>();
	const dirtySketchNames = new Set<string>();
	const removedSketchNames = new Set<string>();
	const dirtyPageIds = new Set<string>();
	const removedPageIds = new Set<string>();
	let labDirty = false;
	let persistFailed = false;
	const pendingEvents: { ts: string; card: string | null; todo: string | null; kind: string; who: string | null; text: string }[] = [];

	function logEvent(kind: string, card: string | null, todo: string | null, who: string | null, text: string, ts: string): void {
		pendingEvents.push({ ts, card, todo, kind, who, text });
	}

	/** base row todo=id,card=null plus one row per linked card (todo stays set): used for notes and thread replies. */
	function logNoteOrReply(kind: "note" | "reply", who: "user" | "lead", todoId: string, cardIds: string[], text: string, ts: string): void {
		logEvent(kind, null, todoId, who, text, ts);
		for (const cardId of cardIds) logEvent(kind, cardId, todoId, who, text, ts);
	}

	/** one row per linked card, or a single card=null row when there are none: used for decisions and todo lifecycle events. */
	function logPerLinkedCard(kind: string, todoId: string, cardIds: string[], who: string | null, text: string, ts: string): void {
		if (cardIds.length === 0) logEvent(kind, null, todoId, who, text, ts);
		else for (const cardId of cardIds) logEvent(kind, cardId, todoId, who, text, ts);
	}

	// ---------- open (or recover) the sqlite file ----------
	let db: DatabaseSync | null = null;
	let stmts: Stmts | null = null;
	let corruptMovedAs: string | null = null;
	// CREATE TABLE IF NOT EXISTS accepts a table of the wrong shape, so a foreign or other-version
	// file only fails at prepare: treat that like corruption too.
	function openDb(): { db: DatabaseSync; stmts: Stmts } {
		const handle = new DatabaseSync(dbFile);
		try {
			handle.exec(SCHEMA_SQL);
			// Older code still works against the wider table (it names its columns).
			const todoCols = new Set((handle.prepare(`PRAGMA table_info(todos)`).all() as { name: string }[]).map((c) => c.name));
			for (const [col, def] of [
				["page_id", "TEXT"],
				["source_message_id", "TEXT"],
				["agent_session", "TEXT"],
			]) {
				if (!todoCols.has(col)) handle.exec(`ALTER TABLE todos ADD COLUMN ${col} ${def}`);
			}
			const prepared = prepareStatements(handle);
			const version = prepared.metaGet.get("schema_version") as { value: string } | undefined;
			if (version && version.value !== SCHEMA_VERSION) throw new Error(`canvas.sqlite schema ${version.value}`);
			return { db: handle, stmts: prepared };
		} catch (err) {
			// Windows refuses the rename below while this handle holds the file open.
			handle.close();
			throw err;
		}
	}
	try {
		({ db, stmts } = openDb());
	} catch {
		try {
			const candidate = `canvas.sqlite.corrupt-${Date.now()}`;
			for (const suffix of ["", "-wal", "-shm"]) {
				const from = dbFile + suffix;
				if (fs.existsSync(from)) fs.renameSync(from, path.join(dir, candidate + suffix));
			}
			corruptMovedAs = candidate;
		} catch {
			// leave the unreadable file in place; the fresh open below uses a clean handle regardless
		}
		try {
			({ db, stmts } = openDb());
		} catch {
			db = null;
			stmts = null;
		}
	}

	// ---------- one-time import, or a normal reload ----------
	const workstreamsPath = resolveWorkstreamsPath(options);
	let lastWorkstreamsContent: string | null = null;
	if (workstreamsPath) {
		try {
			lastWorkstreamsContent = fs.readFileSync(workstreamsPath, "utf8");
		} catch {
			lastWorkstreamsContent = null;
		}
	}

	function generateWorkstreamsMd(): void {
		if (!workstreamsPath) return;
		const pad = (n: number) => String(n).padStart(2, "0");
		const cell = (s: string) => s.replace(/\|/g, "/").replace(/\r?\n/g, " ");
		const lines = [
			"# Workstreams",
			"",
			"Generated from the Workhub canvas cards table on every change; edit cards with canvas_card, not this file.",
			"",
			"| Ticket | Lead session | State | Last update |",
			"|---|---|---|---|",
		];
		for (const c of data.cards) {
			const d = new Date(c.updatedAt);
			const stamp = Number.isNaN(d.getTime())
				? c.updatedAt
				: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
			lines.push(`| ${cell(c.id)} | ${cell(c.lead || "(none)")} | ${cell(c.state)} | ${cell(`${stamp} ${c.status}`.trim())} |`);
		}
		const content = lines.join("\n") + "\n";
		if (content === lastWorkstreamsContent) return;
		try {
			writeAtomic(workstreamsPath, content);
			lastWorkstreamsContent = content;
		} catch {
			// best effort: memory/db stay authoritative
		}
	}

	if (db && stmts) {
		const importedAt = stmts.metaGet.get("imported_at") as { value: string } | undefined;
		if (importedAt === undefined) {
			runImport(db, stmts);
		} else {
			data = loadFromDb(db, stmts);
		}
	}

	function runImport(db: DatabaseSync, stmts: Stmts): void {
		const now = loadNow;
		const importStatePath = resolvePathOption(options.importStatePath, "PI_CANVAS_IMPORT_STATE", path.join(dir, "state.json"));
		const seedPath = resolvePathOption(options.seedPath, "PI_CANVAS_SEED", null);

		let imported = emptyData();
		if (importStatePath) {
			let text: string | null = null;
			try {
				text = fs.readFileSync(importStatePath, "utf8");
			} catch {
				text = null;
			}
			if (text !== null) {
				let parsed: unknown;
				try {
					parsed = JSON.parse(text);
				} catch {
					parsed = undefined;
				}
				if (isObject(parsed)) {
					imported = normalizeLoaded(parsed, now);
				} else {
					imported.feed.push({ t: now, ticket: null, text: `state.json at ${importStatePath} could not be parsed; nothing imported.` });
				}
			}
		}
		data = imported;

		let seedRows: SeedRow[] = [];
		if (seedPath) {
			try {
				seedRows = parseWorkstreamsMarkdown(fs.readFileSync(seedPath, "utf8"));
			} catch {
				// no seed file: nothing to fold into history
			}
		}

		// The old state.json store seeded a card per workstreams.md row on first run, so a state.json
		// can hold dozens of stale "running" cards nobody ever touched. A card that still looks exactly
		// like its seed row (title = id, same lead and mapped state, no thread/links/buttons/pr, no
		// linked to-do) is kept as history only; anything the chief of staff upserted since stays a card.
		const seedByTicket = new Map(seedRows.map((r) => [r.ticket, r]));
		const linkedCardIds = new Set(data.todos.flatMap((t) => t.cardIds));
		const seedOnly = data.cards.filter((c) => {
			const row = seedByTicket.get(c.id);
			return (
				row !== undefined &&
				c.title === c.id &&
				(c.lead ?? "") === row.lead &&
				c.state === row.mappedState &&
				c.thread.length === 0 &&
				c.links.length === 0 &&
				c.images.length === 0 &&
				c.buttons.length === 0 &&
				c.pr === null &&
				!linkedCardIds.has(c.id)
			);
		});
		if (seedOnly.length > 0) {
			const drop = new Set(seedOnly.map((c) => c.id));
			data.cards = data.cards.filter((c) => !drop.has(c.id));
			data.feed.push({
				t: now,
				ticket: null,
				text: `Import: ${data.cards.length} card${data.cards.length === 1 ? "" : "s"} kept from state.json; ${seedOnly.length} untouched workstreams.md seed card${seedOnly.length === 1 ? "" : "s"} kept as history only.`,
			});
		}

		if (corruptMovedAs) {
			const msg = `canvas.sqlite was unreadable and was moved to ${corruptMovedAs}. Started fresh.`;
			data.feed.push({ t: now, ticket: null, text: msg });
			logEvent("feed", null, null, null, msg, now);
		}

		for (const c of data.cards) {
			logEvent("history", c.id, null, null, `imported from state.json: ${c.state}: ${c.status}`, c.updatedAt);
		}
		for (const f of data.feed) {
			logEvent("feed", f.ticket, null, null, f.text, f.t);
		}

		for (const row of seedRows) {
			const historyText = cleanText(`${row.lead} | ${row.state} | ${row.lastUpdate}`, 20000);
			logEvent("history", row.ticket, null, null, historyText, now);
		}

		try {
			db.exec("BEGIN");
			for (const c of data.cards) writeCardRow(stmts, c);
			for (const t of data.todos) writeTodoRow(stmts, t);
			for (const s of data.sketches) writeSketchRow(stmts, s);
			writeLabRow(stmts, data.lab);
			stmts.metaSet.run("page_counter", String(data.pageCounter));
			for (const ev of pendingEvents) stmts.insertEvent.run(ev.ts, ev.card, ev.todo, ev.kind, ev.who, ev.text);
			stmts.metaSet.run("rev", String(data.rev));
			stmts.metaSet.run("todo_counter", String(data.todoCounter));
			stmts.metaSet.run("schema_version", SCHEMA_VERSION);
			stmts.metaSet.run("imported_at", now);
			stmts.metaSet.run("import_source", JSON.stringify({ state: importStatePath ?? null, seed: seedPath ?? null }));
			db.exec("COMMIT");
			pendingEvents.length = 0;
		} catch {
			try {
				db.exec("ROLLBACK");
			} catch {
				// ignore
			}
			// imported_at stays unset: the next createStore() on this dir retries the import, so the
			// seed file must survive until then
			return;
		}

		if (seedPath && workstreamsPath && path.resolve(seedPath) === workstreamsPath && fs.existsSync(seedPath)) {
			try {
				fs.copyFileSync(seedPath, `${workstreamsPath}.pre-canvas`);
			} catch {
				// the rows are in the events table either way
			}
		}
		generateWorkstreamsMd();
	}

	function writeCardRow(stmts: Stmts, card: Card): void {
		stmts.upsertCard.run(
			card.id,
			card.title,
			card.state,
			card.status,
			card.pr ? JSON.stringify(card.pr) : null,
			card.updatedAt,
			card.detail,
			JSON.stringify(card.links),
			JSON.stringify(card.buttons),
			card.lead ?? null,
			JSON.stringify(card.thread),
		);
	}

	function writeTodoRow(stmts: Stmts, todo: Todo): void {
		stmts.upsertTodo.run(
			todo.id,
			seqOfTodoId(todo.id),
			todo.text,
			todo.kind,
			JSON.stringify(todo.options),
			todo.state,
			todo.answer,
			todo.owner,
			todo.createdAt,
			todo.updatedAt,
			JSON.stringify(todo.cardIds),
			JSON.stringify(todo.thread),
			todo.pageId,
			todo.sourceMessageId,
			todo.agentSession ? JSON.stringify(todo.agentSession) : null,
		);
	}

	function writeSketchRow(stmts: Stmts, sheet: SketchSheet): void {
		stmts.upsertSketch.run(sheet.name, sheet.format, sheet.content, sheet.updatedAt);
	}

	function writePageRow(stmts: Stmts, page: StoredPage): void {
		stmts.upsertPage.run(page.id, page.title, page.kind, page.html, page.cardId, page.createdAt, page.updatedAt, page.answeredAt, page.answer);
	}

	function writeLabRow(stmts: Stmts, lab: Lab): void {
		stmts.upsertLab.run(lab.owner, lab.baseline, lab.notes, lab.updatedAt);
	}

	function persist(): void {
		if (!db || !stmts) {
			pendingEvents.length = 0; // memory-only fallback: nothing to write
			return;
		}
		try {
			db.exec("BEGIN");
			for (const id of dirtyCardIds) {
				const card = data.cards.find((c) => c.id === id);
				if (card) writeCardRow(stmts, card);
			}
			for (const id of removedCardIds) stmts.deleteCard.run(id);
			for (const id of removedImageCardIds) stmts.deleteCardImages.run(id);
			for (const id of dirtyImageCardIds) {
				const card = data.cards.find((c) => c.id === id);
				if (card && card.images.length > 0) stmts.upsertCardImages.run(id, JSON.stringify(card.images));
				else stmts.deleteCardImages.run(id);
			}
			for (const id of dirtyTodoIds) {
				const todo = data.todos.find((t) => t.id === id);
				if (todo) writeTodoRow(stmts, todo);
			}
			for (const id of removedTodoIds) stmts.deleteTodo.run(id);
			for (const name of dirtySketchNames) {
				const sheet = data.sketches.find((s) => s.name === name);
				if (sheet) writeSketchRow(stmts, sheet);
			}
			for (const name of removedSketchNames) stmts.deleteSketch.run(name);
			for (const id of dirtyPageIds) {
				const page = data.pages.find((p) => p.id === id);
				if (page) writePageRow(stmts, page);
			}
			for (const id of removedPageIds) stmts.deletePage.run(id);
			if (labDirty) writeLabRow(stmts, data.lab);
			for (const ev of pendingEvents) stmts.insertEvent.run(ev.ts, ev.card, ev.todo, ev.kind, ev.who, ev.text);
			stmts.metaSet.run("rev", String(data.rev));
			stmts.metaSet.run("todo_counter", String(data.todoCounter));
			stmts.metaSet.run("page_counter", String(data.pageCounter));
			db.exec("COMMIT");
			dirtyCardIds.clear();
			removedCardIds.clear();
			dirtyImageCardIds.clear();
			removedImageCardIds.clear();
			dirtyTodoIds.clear();
			removedTodoIds.clear();
			dirtySketchNames.clear();
			removedSketchNames.clear();
			dirtyPageIds.clear();
			removedPageIds.clear();
			labDirty = false;
			pendingEvents.length = 0;
			persistFailed = false;
		} catch {
			try {
				db.exec("ROLLBACK");
			} catch {
				// ignore
			}
			// state stays authoritative in memory; the next mutation's persist() retries these rows too
			if (!persistFailed) {
				persistFailed = true;
				const now = new Date().toISOString();
				pushFeed("Canvas could not write canvas.sqlite; changes are memory-only until a write succeeds.", null, now);
			}
		}
	}

	// Agents are ephemeral and read from disk only by refreshAgents() (the server poll); snapshot()
	// must stay cheap because it runs on every mutation and every SSE broadcast.
	let agentsCache: AgentInfo[] = [];
	let agentsJson = "[]";
	function refreshAgents(): boolean {
		const next = readAgents();
		const json = JSON.stringify(next);
		if (json === agentsJson) return false;
		agentsJson = json;
		agentsCache = next;
		return true;
	}

	// Same ephemeral pattern as agentsCache: read from the shared registry only by refreshUsage()
	// (the server poll), never persisted, undefined entirely when the registry isn't loaded.
	let usageCache: UsageWindowSnapshot[] | undefined;
	let usageJson = "";
	function refreshUsage(): boolean {
		const next = readUsageWindows();
		const json = JSON.stringify(next ?? null);
		if (json === usageJson) return false;
		usageJson = json;
		usageCache = next;
		return true;
	}

	function snapshot(): Snapshot {
		const open = data.todos.filter((t) => t.state === "open");
		return {
			rev: data.rev,
			serverTime: new Date().toISOString(),
			openCount: open.length,
			needsCount: open.filter((t) => t.owner !== "cos").length,
			workstreams: data.cards,
			sketches: data.sketches,
			pages: data.pages.map(pageMeta),
			todos: data.todos,
			feed: data.feed,
			lab: data.lab,
			agents: agentsCache,
			...(usageCache !== undefined ? { usage: usageCache } : {}),
		};
	}

	function changed(): void {
		data.rev++;
		const cardsTouched = dirtyCardIds.size > 0 || removedCardIds.size > 0;
		persist();
		if (cardsTouched) generateWorkstreamsMd();
		if (listeners.size === 0) return;
		const snap = snapshot();
		for (const fn of [...listeners]) {
			try {
				fn(snap);
			} catch {
				// a bad listener must not break a mutation
			}
		}
	}

	/** Default path: a card note that reaches the chief of staff, same as before the "send to lead" toggle existed. */
	function noteCardToChief(card: Card, text: string, now: string): ActionResult {
		pushThread(card.thread, "user", text, now);
		dirtyCardIds.add(card.id);
		logEvent("note", card.id, null, "user", text, now);
		pushFeed(`Note on ${card.id}: ${text}`.slice(0, 500), card.id, now);
		changed();
		return { ok: true, event: { kind: "note_card", cardId: card.id, cardTitle: card.title, text } };
	}

	/** A card note delivered straight to its running lead: the thread shows who it went to, and the chief of staff gets only a low-key FYI. */
	function noteCardToLead(card: Card, text: string, leadSessionName: string, now: string): ActionResult {
		pushThread(card.thread, "user", text, now, leadSessionName);
		dirtyCardIds.add(card.id);
		logEvent("note", card.id, null, "user", text, now);
		pushFeed(`Note on ${card.id} -> lead ${leadSessionName}: ${text}`.slice(0, 500), card.id, now);
		changed();
		return { ok: true, event: { kind: "note_card_to_lead", cardId: card.id, cardTitle: card.title, text, leadSessionName } };
	}

	function deleteSketchSheet(rawSheet: unknown): boolean {
		const name = cleanSheetName(rawSheet);
		const idx = data.sketches.findIndex((s) => s.name === name);
		if (idx < 0) return false;
		data.sketches.splice(idx, 1);
		dirtySketchNames.delete(name);
		removedSketchNames.add(name);
		pushFeed(`sketch deleted: ${name}`, null, new Date().toISOString());
		changed();
		return true;
	}

	function pushFeed(text: string, ticket: string | null, now: string): void {
		data.feed.push({ t: now, ticket, text });
		if (data.feed.length > MAX_FEED) data.feed = data.feed.slice(-MAX_FEED);
		logEvent("feed", ticket, null, null, text, now);
	}

	function pushThread(thread: Todo["thread"], who: "user" | "lead", text: string, now: string, sentTo?: string): void {
		const entry: ThreadEntry = { t: now, who, text };
		if (sentTo) entry.sentTo = sentTo;
		thread.push(entry);
		if (thread.length > MAX_THREAD) thread.splice(0, thread.length - MAX_THREAD);
	}

	/** A running top-level lead for this card, i.e. a lead run (not a worker) whose label matches the card id. */
	function findRunningTopLevelLead(cardId: string): AgentInfo | null {
		return readAgents().find((a) => a.label === cardId && a.tier === "lead" && a.status === "running") ?? null;
	}

	function pruneTodos(): void {
		while (data.todos.length > MAX_TODOS) {
			const idx = data.todos.findIndex((t) => t.state !== "open");
			if (idx < 0) break;
			const [removed] = data.todos.splice(idx, 1);
			removedTodoIds.add(removed.id);
			dirtyTodoIds.delete(removed.id);
		}
	}

	return {
		dir,
		snapshot,
		refreshAgents,
		refreshUsage,
		subscribe(fn) {
			listeners.add(fn);
			return () => {
				listeners.delete(fn);
			};
		},

		upsertCard(input) {
			const now = new Date().toISOString();
			const id = cleanLine(input.id, 64);
			if (!id) return null;
			const idx = data.cards.findIndex((c) => c.id === id);
			const existing = idx >= 0 ? data.cards[idx] : null;
			const card = mergeCard(existing, input, now);
			if (!card) return null;
			if (idx >= 0) data.cards[idx] = card;
			else data.cards.push(card);
			dirtyCardIds.add(card.id);
			removedCardIds.delete(card.id);
			if (!existing) {
				logEvent("created", card.id, null, null, `${card.state}${card.status ? ": " + card.status : ""}`, now);
			} else if (existing.state !== card.state) {
				logEvent("state", card.id, null, null, `${existing.state} -> ${card.state}${card.status ? ": " + card.status : ""}`, now);
			} else if (existing.status !== card.status) {
				logEvent("status", card.id, null, null, card.status, now);
			}
			changed();
			return card;
		},

		addCardImage(rawId, rawSrc, rawCaption) {
			const id = cleanLine(rawId, 64);
			const idx = data.cards.findIndex((c) => c.id === id);
			if (idx < 0 || typeof rawSrc !== "string" || !IMAGE_SRC_RE.test(rawSrc)) return null;
			const caption = cleanLine(rawCaption, MAX_IMAGE_CAPTION);
			const now = new Date().toISOString();
			const images = data.cards[idx].images.filter((i) => i.src !== rawSrc);
			images.push({ src: rawSrc, caption });
			if (images.length > MAX_CARD_IMAGES) images.splice(0, images.length - MAX_CARD_IMAGES);
			const card: Card = { ...data.cards[idx], images, updatedAt: now };
			data.cards[idx] = card;
			dirtyCardIds.add(id);
			dirtyImageCardIds.add(id);
			logEvent("image", id, null, null, caption ? `image: ${caption}` : "image added", now);
			changed();
			return card;
		},

		removeCard(rawId) {
			const id = cleanLine(rawId, 64);
			const idx = data.cards.findIndex((c) => c.id === id);
			if (idx < 0) return false;
			data.cards.splice(idx, 1);
			removedCardIds.add(id);
			removedImageCardIds.add(id);
			dirtyImageCardIds.delete(id);
			dirtyCardIds.delete(id);
			const now = new Date().toISOString();
			for (const t of data.todos) {
				if (t.cardIds.includes(id)) {
					t.cardIds = t.cardIds.filter((c) => c !== id);
					t.updatedAt = now;
					dirtyTodoIds.add(t.id);
				}
			}
			logEvent("removed", id, null, null, "removed", now);
			changed();
			return true;
		},

		pruneDone(maxAgeMs, nowMs = Date.now()) {
			const removed: string[] = [];
			for (const c of data.cards) {
				if (c.state !== "done") continue;
				const t = Date.parse(c.updatedAt);
				if (Number.isFinite(t) && nowMs - t >= maxAgeMs) removed.push(c.id);
			}
			if (removed.length === 0) return removed;
			const now = new Date(nowMs).toISOString();
			data.cards = data.cards.filter((c) => !removed.includes(c.id));
			for (const id of removed) {
				removedCardIds.add(id);
				removedImageCardIds.add(id);
				dirtyImageCardIds.delete(id);
				dirtyCardIds.delete(id);
				logEvent("removed", id, null, null, "removed", now);
			}
			for (const t of data.todos) {
				if (t.cardIds.some((id) => removed.includes(id))) {
					t.cardIds = t.cardIds.filter((id) => !removed.includes(id));
					t.updatedAt = now;
					dirtyTodoIds.add(t.id);
				}
			}
			pushFeed(`Removed ${removed.length} done card${removed.length === 1 ? "" : "s"} older than a day: ${removed.join(", ")}`.slice(0, 500), null, now);
			changed();
			return removed;
		},

		addTodo(input) {
			const text = cleanLine(input.text, 500);
			if (!text) return null;
			const kind = input.kind === "decision" ? "decision" : "todo";
			let options: string[] = [];
			if (kind === "decision") {
				options = cleanStringList(input.options, 60, 6);
				if (options.length < 2) return null;
			}
			const now = new Date().toISOString();
			const todo: Todo = {
				id: `t${++data.todoCounter}`,
				text,
				kind,
				options,
				state: "open",
				answer: null,
				owner: kind === "decision" ? "user" : isOwner(input.owner) ? input.owner : "user",
				createdAt: now,
				updatedAt: now,
				cardIds: cleanCardIds(input.cardIds),
				thread: [],
				pageId: data.pages.some((p) => p.id === input.pageId) ? (input.pageId as string) : null,
				sourceMessageId: cleanSourceMessageId(input.sourceMessageId),
				agentSession: cleanAgentSession(input.agentSession),
			};
			data.todos.push(todo);
			dirtyTodoIds.add(todo.id);
			removedTodoIds.delete(todo.id);
			logPerLinkedCard("todo", todo.id, todo.cardIds, null, `added: ${todo.text}`, now);
			pruneTodos();
			changed();
			return todo;
		},

		updateTodo(rawId, patch) {
			const id = cleanLine(rawId, 20);
			const todo = data.todos.find((t) => t.id === id);
			if (!todo) return null;
			const oldText = todo.text;
			let textChanged = false;
			let stateChanged = false;
			let cardsChanged = false;
			let ownerChanged = false;
			if (patch.text !== undefined) {
				const text = cleanLine(patch.text, 500);
				if (text && text !== todo.text) {
					todo.text = text;
					textChanged = true;
				}
			}
			if (patch.state === "open") {
				if (todo.state !== "open") stateChanged = true;
				todo.state = "open";
				todo.answer = null;
			} else if (patch.state === "done") {
				if (todo.state !== "done") stateChanged = true;
				todo.state = "done";
			}
			if (patch.cardIds !== undefined) {
				todo.cardIds = cleanCardIds(patch.cardIds);
				cardsChanged = true;
			}
			if (todo.kind !== "decision" && isOwner(patch.owner) && patch.owner !== todo.owner) {
				todo.owner = patch.owner;
				ownerChanged = true;
			}
			todo.updatedAt = new Date().toISOString();
			dirtyTodoIds.add(todo.id);
			const parts: string[] = [];
			if (textChanged) parts.push(`text: "${oldText}" -> "${todo.text}"`);
			if (stateChanged) parts.push(`state -> ${todo.state}`);
			if (cardsChanged) parts.push("linked cards updated");
			if (ownerChanged) parts.push(`owner -> ${todo.owner}`);
			if (parts.length > 0) logPerLinkedCard("todo", todo.id, todo.cardIds, null, parts.join(", "), todo.updatedAt);
			changed();
			return todo;
		},

		postFeed(rawText, rawTicket) {
			const text = cleanLine(rawText, 500);
			if (!text) return false;
			const ticket = cleanLine(rawTicket, 64);
			pushFeed(text, ticket || null, new Date().toISOString());
			changed();
			return true;
		},

		setLab(patch) {
			if (patch.owner !== undefined) data.lab.owner = cleanLine(patch.owner, 200);
			if (patch.baseline !== undefined) data.lab.baseline = cleanLine(patch.baseline, 200);
			if (patch.notes !== undefined) data.lab.notes = cleanText(patch.notes, 2000);
			data.lab.updatedAt = new Date().toISOString();
			labDirty = true;
			changed();
			return data.lab;
		},

		addThreadReply(target, rawId, rawText) {
			const text = cleanLine(rawText, 1000);
			if (!text) return false;
			const now = new Date().toISOString();
			if (target === "card") {
				const card = data.cards.find((c) => c.id === cleanLine(rawId, 64));
				if (!card) return false;
				pushThread(card.thread, "lead", text, now);
				dirtyCardIds.add(card.id);
				logEvent("reply", card.id, null, "lead", text, now);
			} else if (target === "todo") {
				const todo = data.todos.find((t) => t.id === cleanLine(rawId, 20));
				if (!todo) return false;
				pushThread(todo.thread, "lead", text, now);
				dirtyTodoIds.add(todo.id);
				logNoteOrReply("reply", "lead", todo.id, todo.cardIds, text, now);
			} else {
				return false;
			}
			changed();
			return true;
		},

		addEvent(rawCard, rawKind, rawText) {
			const card = cleanLine(rawCard, 64);
			const kind = cleanLine(rawKind, 32);
			const text = cleanText(rawText, 2000);
			if (!card || !kind || !text) return;
			// Logged straight to the events table, not through changed(): this is a timeline entry from
			// outside canvas's own mutations (a dispatch, steer, progress note or result), not a card
			// change, so it must not touch data.rev or push an SSE snapshot.
			logEvent(kind, card, null, null, text, new Date().toISOString());
			persist();
		},

		sketchSet(rawSheet, rawContent, rawFormat) {
			const name = cleanSheetName(rawSheet);
			const content = clampSketchContent(cleanText(rawContent, MAX_SKETCH_BYTES));
			const now = new Date().toISOString();
			const idx = data.sketches.findIndex((s) => s.name === name);
			const format = isSketchFormat(rawFormat) ? rawFormat : idx >= 0 ? data.sketches[idx].format : "markdown";
			const sheet: SketchSheet = { name, format, content, updatedAt: now };
			if (idx >= 0) data.sketches[idx] = sheet;
			else {
				if (data.sketches.length >= MAX_SKETCHES) return null;
				data.sketches.push(sheet);
			}
			dirtySketchNames.add(name);
			changed();
			return sheet;
		},

		sketchAppend(rawSheet, rawContent, rawFormat) {
			const name = cleanSheetName(rawSheet);
			const add = cleanText(rawContent, MAX_SKETCH_BYTES);
			if (!add) return null;
			const now = new Date().toISOString();
			const idx = data.sketches.findIndex((s) => s.name === name);
			if (idx < 0) {
				if (data.sketches.length >= MAX_SKETCHES) return null;
				const format = isSketchFormat(rawFormat) ? rawFormat : "markdown";
				const sheet: SketchSheet = { name, format, content: clampSketchContent(add), updatedAt: now };
				data.sketches.push(sheet);
				dirtySketchNames.add(name);
				changed();
				return sheet;
			}
			const existing = data.sketches[idx];
			const format = isSketchFormat(rawFormat) ? rawFormat : existing.format;
			const sep = existing.content && format === "markdown" ? "\n\n" : "\n";
			const content = clampSketchContent(existing.content ? existing.content + sep + add : add);
			const sheet: SketchSheet = { name, format, content, updatedAt: now };
			data.sketches[idx] = sheet;
			dirtySketchNames.add(name);
			changed();
			return sheet;
		},

		sketchAddImage(rawSheet, rawSrc, rawCaption) {
			if (typeof rawSrc !== "string" || !IMAGE_SRC_RE.test(rawSrc)) return { ok: false, error: "not a Workhub image path" };
			const name = cleanSheetName(rawSheet);
			const caption = cleanLine(rawCaption, MAX_IMAGE_CAPTION);
			const existing = data.sketches.find((s) => s.name === name);
			const format = existing?.format ?? "markdown";
			let add: string;
			if (format === "svg") return { ok: false, error: "svg sheets cannot hold images; use a markdown or html sheet" };
			if (format === "html") {
				const cap = caption.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
				add = `<p><img src="${rawSrc}" alt="${cap}" title="${cap}">${cap ? `<br>${cap}` : ""}</p>`;
			} else {
				add = `![${caption.replace(/[\[\]()]/g, "")}](${rawSrc})`;
			}
			const sheet = this.sketchAppend(name, add, format);
			return sheet ? { ok: true, sheet } : { ok: false, error: "could not add to the sheet (too many sheets?)" };
		},

		sketchClear(rawSheet) {
			const name = cleanSheetName(rawSheet);
			const idx = data.sketches.findIndex((s) => s.name === name);
			if (idx < 0) return false;
			data.sketches[idx] = { ...data.sketches[idx], content: "", updatedAt: new Date().toISOString() };
			dirtySketchNames.add(name);
			changed();
			return true;
		},

		sketchDelete: deleteSketchSheet,

		pageUpsert(input) {
			const now = new Date().toISOString();
			const wantsId = input.id !== undefined && input.id !== null && input.id !== "";
			if (wantsId && !cleanPageId(input.id)) return { error: "bad page id (lowercase letters, digits and dashes, up to 64 characters)" };
			const existing = wantsId ? data.pages.find((p) => p.id === input.id) : undefined;
			if (input.html !== undefined && (typeof input.html !== "string" || Buffer.byteLength(input.html, "utf8") > MAX_PAGE_HTML_BYTES)) {
				return { error: `html must be text of at most ${MAX_PAGE_HTML_BYTES / 1024} KB` };
			}
			if (!existing && data.pages.length >= MAX_PAGES) return { error: `too many pages (max ${MAX_PAGES}); delete one first` };
			let id: string;
			if (existing) id = existing.id;
			else if (wantsId) id = input.id as string;
			else {
				do id = `p${++data.pageCounter}`;
				while (data.pages.some((p) => p.id === id));
			}
			const page: StoredPage = existing ?? { id, title: id, kind: "report", html: "", cardId: null, createdAt: now, updatedAt: now, answeredAt: null, answer: null };
			if (input.title !== undefined) {
				const title = cleanLine(input.title, 120);
				if (title) page.title = title;
			}
			if (input.kind === "sheet" || input.kind === "report") page.kind = input.kind;
			if (input.cardId !== undefined) page.cardId = cleanLine(input.cardId, 64) || null;
			const reopened: string[] = [];
			if (typeof input.html === "string") {
				page.html = input.html;
				if (page.answeredAt) {
					// Only to-dos the answer itself closed (same timestamp) come back; one the user ticked later stays done.
					for (const t of data.todos) {
						if (t.pageId !== id || t.state !== "done" || t.updatedAt !== page.answeredAt) continue;
						t.state = "open";
						t.updatedAt = now;
						dirtyTodoIds.add(t.id);
						reopened.push(t.id);
					}
				}
				page.answeredAt = null;
				page.answer = null;
			}
			page.updatedAt = now;
			if (!existing) data.pages.push(page);
			dirtyPageIds.add(id);
			removedPageIds.delete(id);
			if (page.cardId) logEvent("page", page.cardId, null, null, `page ${id} ${existing ? "updated" : "created"}: ${page.title}`, now);
			for (const todoId of reopened) logEvent("todo", null, todoId, null, "reopened (page updated)", now);
			changed();
			return pageMeta(page);
		},

		pageDelete(rawId) {
			const idx = data.pages.findIndex((p) => p.id === rawId);
			if (idx < 0) return false;
			const [page] = data.pages.splice(idx, 1);
			dirtyPageIds.delete(page.id);
			removedPageIds.add(page.id);
			const now = new Date().toISOString();
			for (const t of data.todos) {
				if (t.pageId !== page.id) continue;
				t.pageId = null;
				t.updatedAt = now;
				dirtyTodoIds.add(t.id);
			}
			if (page.cardId) logEvent("page", page.cardId, null, null, `page ${page.id} deleted`, now);
			changed();
			return true;
		},

		pageHtml(rawId) {
			return data.pages.find((p) => p.id === rawId)?.html ?? null;
		},

		pageGet(rawId) {
			const page = data.pages.find((p) => p.id === rawId);
			return page ? pageMeta(page) : null;
		},

		cardHistory(rawId, limit) {
			if (!db || !stmts) return [];
			const id = cleanLine(rawId, 64);
			if (!id) return [];
			const lim = Math.min(500, Math.max(1, Math.floor(limit ?? 200)));
			const rows = stmts.historyByCard.all(id, lim) as { ts: string; kind: string; who: string | null; todo: string | null; text: string }[];
			return rows.reverse().map((r) => ({ t: r.ts, kind: r.kind, who: r.who ?? null, todo: r.todo ?? null, text: r.text }));
		},

		queryEvents(filter) {
			if (!db) return { events: [], total: 0 };
			const card = filter.card ? cleanLine(filter.card, 64) : null;
			const kind = filter.kind ? cleanLine(filter.kind, 32) : null;
			const text = filter.text ? cleanLine(filter.text, 200) : null;
			const since = filter.sinceIso && isIso(filter.sinceIso) ? filter.sinceIso : null;
			const limit = Math.min(500, Math.max(1, Math.floor(filter.limit ?? 50)));

			const conditions: string[] = [];
			const params: (string | number)[] = [];
			if (card) {
				conditions.push("card = ?");
				params.push(card);
			}
			if (kind) {
				conditions.push("kind = ?");
				params.push(kind);
			}
			if (since) {
				conditions.push("ts >= ?");
				params.push(since);
			}
			if (text) {
				conditions.push("text LIKE ? ESCAPE '\\'");
				params.push(`%${text.replace(/[\\%_]/g, "\\$&")}%`);
			}
			const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";

			const total = (db.prepare(`SELECT COUNT(*) AS n FROM events ${where}`).get(...params) as { n: number }).n;
			const rows = db.prepare(`SELECT ts, card, kind, text FROM events ${where} ORDER BY id DESC LIMIT ?`).all(...params, limit) as {
				ts: string;
				card: string | null;
				kind: string;
				text: string;
			}[];
			return { events: rows.map((r) => ({ t: r.ts, card: r.card ?? null, kind: r.kind, text: r.text })), total };
		},

		backupTo(destPath) {
			if (!db) return false;
			try {
				// destPath is built internally (see index.ts nightly backup), never from tool input, so a literal is safe.
				db.exec(`VACUUM INTO '${destPath.replace(/'/g, "''")}'`);
				return true;
			} catch {
				return false;
			}
		},

		close() {
			try {
				db?.close();
			} catch {
				// ignore
			}
		},

		applyAction(action) {
			if (!isObject(action) || typeof action.type !== "string") return { ok: false, status: 400 };
			const now = new Date().toISOString();
			switch (action.type) {
				case "todo_done":
				case "todo_reopen": {
					if (typeof action.id !== "string") return { ok: false, status: 400 };
					const todo = data.todos.find((t) => t.id === action.id);
					if (!todo) return { ok: false, status: 404 };
					if (todo.kind !== "todo") return { ok: false, status: 400 };
					const wantDone = action.type === "todo_done";
					if ((todo.state === "done") === wantDone) return { ok: true, event: null };
					todo.state = wantDone ? "done" : "open";
					todo.updatedAt = now;
					dirtyTodoIds.add(todo.id);
					pushFeed(`${wantDone ? "Ticked" : "Reopened"} ${todo.id}: ${todo.text}`.slice(0, 500), null, now);
					logPerLinkedCard("todo", todo.id, todo.cardIds, null, wantDone ? "done" : "reopened", now);
					changed();
					return { ok: true, event: { kind: wantDone ? "done" : "reopened", todoId: todo.id, text: todo.text } };
				}
				case "decision": {
					if (typeof action.id !== "string" || typeof action.answer !== "string") return { ok: false, status: 400 };
					const todo = data.todos.find((t) => t.id === action.id);
					if (!todo) return { ok: false, status: 404 };
					if (todo.kind !== "decision" || todo.state !== "open") return { ok: false, status: 400 };
					const isOther = action.other === true;
					let answer: string;
					if (isOther) {
						answer = cleanLine(action.answer, 1000);
						if (!answer) return { ok: false, status: 400 };
					} else {
						if (!todo.options.includes(action.answer)) return { ok: false, status: 400 };
						answer = action.answer;
					}
					todo.state = "answered";
					todo.answer = answer;
					todo.updatedAt = now;
					dirtyTodoIds.add(todo.id);
					pushFeed(`Answered ${todo.id}${isOther ? " (other)" : ""} "${todo.answer}": ${todo.text}`.slice(0, 500), null, now);
					logPerLinkedCard("decision", todo.id, todo.cardIds, null, `${todo.text} -> ${answer}`, now);
					changed();
					return {
						ok: true,
						event: { kind: "decision", todoId: todo.id, text: todo.text, answer, other: isOther, cardIds: [...todo.cardIds] },
					};
				}
				case "page_submit": {
					if (typeof action.id !== "string") return { ok: false, status: 400 };
					const page = data.pages.find((p) => p.id === action.id);
					if (!page) return { ok: false, status: 404 };
					if (!isObject(action.answer)) return { ok: false, status: 400 };
					if (page.answeredAt) return { ok: false, status: 409 };
					const answerJson = JSON.stringify(action.answer);
					if (Buffer.byteLength(answerJson, "utf8") > MAX_PAGE_ANSWER_BYTES) return { ok: false, status: 413 };
					page.answeredAt = now;
					page.answer = answerJson;
					dirtyPageIds.add(page.id);
					const todoIds: string[] = [];
					for (const t of data.todos) {
						if (t.pageId !== page.id || t.state !== "open" || t.kind !== "todo") continue;
						t.state = "done";
						t.updatedAt = now;
						dirtyTodoIds.add(t.id);
						todoIds.push(t.id);
						logPerLinkedCard("todo", t.id, t.cardIds, null, "done (page answered)", now);
					}
					pushFeed(`Answered page ${page.id}: ${page.title}`.slice(0, 500), page.cardId, now);
					if (page.cardId) logEvent("page_answered", page.cardId, null, "user", `page ${page.id} answered`, now);
					changed();
					return { ok: true, event: { kind: "page_answered", pageId: page.id, title: page.title, answer: answerJson, todoIds, cardId: page.cardId } };
				}
				case "sketch_delete": {
					if (typeof action.sheet !== "string") return { ok: false, status: 400 };
					return deleteSketchSheet(action.sheet) ? { ok: true, event: null } : { ok: false, status: 404 };
				}
				case "todo_edit": {
					if (typeof action.id !== "string" || typeof action.text !== "string") return { ok: false, status: 400 };
					const todo = data.todos.find((t) => t.id === action.id);
					if (!todo) return { ok: false, status: 404 };
					if (todo.kind !== "todo") return { ok: false, status: 400 };
					const text = cleanLine(action.text, 500);
					if (!text) return { ok: false, status: 400 };
					if (text === todo.text) return { ok: true, event: null };
					const oldText = todo.text;
					todo.text = text;
					todo.updatedAt = now;
					dirtyTodoIds.add(todo.id);
					pushFeed(`Edited ${todo.id}: "${oldText}" -> "${text}"`.slice(0, 500), null, now);
					logPerLinkedCard("todo", todo.id, todo.cardIds, null, `${oldText} -> ${text}`, now);
					changed();
					return { ok: true, event: { kind: "edited_todo", todoId: todo.id, oldText, newText: text } };
				}
				case "todo_owner": {
					if (typeof action.id !== "string" || !isOwner(action.owner)) return { ok: false, status: 400 };
					const todo = data.todos.find((t) => t.id === action.id);
					if (!todo) return { ok: false, status: 404 };
					if (todo.kind !== "todo") return { ok: false, status: 400 };
					if (todo.owner === action.owner) return { ok: true, event: null };
					todo.owner = action.owner;
					todo.updatedAt = now;
					dirtyTodoIds.add(todo.id);
					const line =
						action.owner === "cos"
							? `to-do ${todo.id} is now watched by the chief of staff`
							: `to-do ${todo.id} now needs the user`;
					pushFeed(line, null, now);
					changed();
					return { ok: true, event: null };
				}
				case "note": {
					if (typeof action.id !== "string" || typeof action.text !== "string") return { ok: false, status: 400 };
					const text = cleanLine(action.text, 1000);
					if (!text) return { ok: false, status: 400 };
					if (action.target === "card") {
						const card = data.cards.find((c) => c.id === action.id);
						if (!card) return { ok: false, status: 404 };
						// The user's "Send to lead" toggle (default on when a lead is running): skip the lead
						// lookup entirely when he explicitly asked for the chief of staff instead.
						const wantLead = action.toLead !== false;
						const lead = wantLead ? findRunningTopLevelLead(card.id) : null;
						if (lead) {
							return steerLead(lead.sessionName, `From the user (Workhub note): ${text}`).then((outcome) =>
								outcome.ok ? noteCardToLead(card, text, lead.sessionName, now) : noteCardToChief(card, text, now),
							);
						}
						return noteCardToChief(card, text, now);
					}
					if (action.target === "todo") {
						const todo = data.todos.find((t) => t.id === action.id);
						if (!todo) return { ok: false, status: 404 };
						pushThread(todo.thread, "user", text, now);
						dirtyTodoIds.add(todo.id);
						logNoteOrReply("note", "user", todo.id, todo.cardIds, text, now);
						pushFeed(`Note on ${todo.id}: ${text}`.slice(0, 500), null, now);
						changed();
						return { ok: true, event: { kind: "note_todo", todoId: todo.id, todoText: todo.text, text } };
					}
					return { ok: false, status: 400 };
				}
				case "button": {
					if (typeof action.cardId !== "string" || typeof action.label !== "string") return { ok: false, status: 400 };
					const card = data.cards.find((c) => c.id === action.cardId);
					if (!card) return { ok: false, status: 404 };
					if (!card.buttons.includes(action.label)) return { ok: false, status: 400 };
					pushFeed(`Button "${action.label}" pressed on ${card.id}`.slice(0, 500), card.id, now);
					changed();
					return { ok: true, event: { kind: "button", label: action.label, cardId: card.id, cardTitle: card.title } };
				}
				default:
					return { ok: false, status: 400 };
			}
		},
	};
}

/** The terminal pi's own workstreams.md (<agent dir>/workstreams.md) is hand-kept and must never be overwritten by a copy of this extension. */
function resolveWorkstreamsPath(options: StoreOptions): string | null {
	const configured = resolvePathOption(options.workstreamsPath, "PI_CANVAS_WORKSTREAMS", null);
	if (!configured) return null;
	const resolved = path.resolve(configured);
	const guarded = path.join(os.homedir(), ".pi", "agent");
	const a = process.platform === "win32" ? resolved.toLowerCase() : resolved;
	const b = process.platform === "win32" ? guarded.toLowerCase() : guarded;
	if (a === b || a.startsWith(b + path.sep)) return null;
	return resolved;
}
