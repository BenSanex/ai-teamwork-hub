/**
 * Upward mailbox: lets a running lead send a note to the chief-of-staff
 * session without ending its own turn.
 *
 * A subagent is a separate `pi` process whose only built-in channel to its
 * parent is the final result. For mid-flight progress notes the child drops a
 * JSON file in a shared directory and the root session polls that directory,
 * deleting each file as it injects the note into its own conversation.
 *
 * Questions that need an answer deliberately do NOT go through here. A lead
 * that needs a decision ends its turn with status "blocked"; the root answers
 * by resuming its session. Blocking a live process on a human reply would tie
 * it up for however long the human takes.
 *
 * This file also carries the reverse direction: `postSteerMessage` /
 * `watchDownInbox`, below, let the root push a message into a still-running
 * lead without killing and resuming it. See the `steer_subagent` tool in
 * index.ts for the write side and the child's session_start handler for the
 * read side.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { updateRunNote } from "./sessions.ts";

export interface MailboxNote {
	runId: string;
	sessionName: string;
	label: string;
	message: string;
	createdAt: string;
	/**
	 * "progress" is a mid-flight note from a still-running lead; "final" is a
	 * background job's finished/failed/stopped outcome; "watchdog" is a stall/dead-process
	 * alert from extensions/watchdog. All routed through here because this is the only
	 * channel that survives a /reload of the root session. Missing means "progress", so
	 * notes posted before this field existed still parse.
	 */
	kind?: "progress" | "final" | "watchdog";
	/** Set when kind is "final"; mirrors how the background job ended. */
	status?: "finished" | "failed" | "stopped";
}

const POLL_INTERVAL_MS = 2000;

/**
 * Real delivery goes to the chief of staff's live session via a shared on-disk directory
 * polled by the root session - any test that calls postNote/postSteerMessage without
 * redirecting this hits that real mailbox and lands a message in the user's actual conversation.
 * Set PI_SUBAGENT_TEST_MAILBOX_DIR (a test-owned temp directory) to isolate a test run;
 * nothing in the live `pi` process ever sets this.
 */
export function getMailboxDir(): string {
	const override = process.env.PI_SUBAGENT_TEST_MAILBOX_DIR?.trim();
	return override ? path.resolve(override) : path.join(getAgentDir(), "subagent-mailbox");
}

/**
 * Downward steering channel: lets the chief-of-staff (root) push a message
 * into a lead that is still running, the same way the user can queue a
 * message to the root session mid-turn.
 *
 * Unlike the upward mailbox (one shared directory, every reader polls all of
 * it), this is one directory per target session id, because a steer message
 * has exactly one intended reader and nothing else in the tree should see it.
 */
export interface SteerMessage {
	message: string;
	createdAt: string;
}

function getDownInboxDir(sessionId: string): string {
	return path.join(getMailboxDir(), "down", sessionId);
}

/** Drop a steering message in the target session's inbox. Returns the file written. */
export function postSteerMessage(sessionId: string, message: string): string {
	const dir = getDownInboxDir(sessionId);
	fs.mkdirSync(dir, { recursive: true });
	const note: SteerMessage = { message, createdAt: new Date().toISOString() };
	// Same timestamp+random naming as the upward mailbox, for the same reason:
	// ordered delivery without collisions when two steers land in one tick.
	const file = path.join(dir, `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`);
	const tmp = `${file}.tmp`;
	fs.writeFileSync(tmp, JSON.stringify(note, null, "\t"));
	fs.renameSync(tmp, file);
	return file;
}

/**
 * Poll this process's own inbox and hand each message to `deliver`, oldest
 * first. Returns a stop function. Same delete-on-delivery, tolerate-partial-
 * writes semantics as `watchMailbox`.
 */
export function watchDownInbox(sessionId: string, deliver: (note: SteerMessage) => void): () => void {
	const dir = getDownInboxDir(sessionId);
	fs.mkdirSync(dir, { recursive: true });
	let stopped = false;

	const tick = () => {
		if (stopped) return;
		let names: string[];
		try {
			names = fs.readdirSync(dir).filter((n) => n.endsWith(".json")).sort();
		} catch {
			return;
		}
		for (const name of names) {
			const file = path.join(dir, name);
			let note: SteerMessage | undefined;
			try {
				note = JSON.parse(fs.readFileSync(file, "utf8")) as SteerMessage;
			} catch {
				// Half-written or corrupt; leave it for the next tick.
				continue;
			}
			try {
				fs.unlinkSync(file);
			} catch {
				continue;
			}
			deliver(note);
		}
	};

	tick();
	const timer = setInterval(tick, POLL_INTERVAL_MS);
	return () => {
		stopped = true;
		clearInterval(timer);
	};
}

export function postNote(note: MailboxNote): string {
	const dir = getMailboxDir();
	fs.mkdirSync(dir, { recursive: true });
	// Timestamp prefix keeps delivery ordered; a random suffix avoids collisions
	// when one lead posts twice in the same millisecond.
	const file = path.join(dir, `${Date.now()}-${note.runId}-${Math.random().toString(36).slice(2, 8)}.json`);
	const tmp = `${file}.tmp`;
	fs.writeFileSync(tmp, JSON.stringify(note, null, "\t"));
	fs.renameSync(tmp, file);
	// The mailbox file is consumed on delivery; the run record keeps the latest note for anything
	// that shows the tree (the workhub agents panel).
	if ((note.kind ?? "progress") === "progress" && note.runId !== "unknown") updateRunNote(note.runId, note.message, note.createdAt);
	return file;
}

/**
 * Poll the mailbox and hand each note to `deliver`, oldest first. Returns a
 * stop function. Files are removed once delivered, so a crash mid-delivery at
 * worst re-delivers one note on the next tick rather than losing it.
 */
export function watchMailbox(deliver: (note: MailboxNote) => void): () => void {
	const dir = getMailboxDir();
	fs.mkdirSync(dir, { recursive: true });
	let stopped = false;

	const tick = () => {
		if (stopped) return;
		let names: string[];
		try {
			names = fs.readdirSync(dir).filter((n) => n.endsWith(".json")).sort();
		} catch {
			return;
		}
		for (const name of names) {
			const file = path.join(dir, name);
			let note: MailboxNote | undefined;
			try {
				note = JSON.parse(fs.readFileSync(file, "utf8")) as MailboxNote;
			} catch {
				// Half-written or corrupt; leave it for the next tick or manual cleanup.
				continue;
			}
			try {
				fs.unlinkSync(file);
			} catch {
				continue;
			}
			deliver(note);
		}
	};

	tick();
	const timer = setInterval(tick, POLL_INTERVAL_MS);
	return () => {
		stopped = true;
		clearInterval(timer);
	};
}
