import type { CanvasEvent } from "./state.ts";

const MAX_FIELD = 120;
const MAX_TEXT = 400;
const MAX_FREE = 1000;

/**
 * Make a user-derived string safe to place inside one `[canvas] ...` line:
 * control characters and whitespace runs collapse to one space, the text is clipped,
 * and double quotes are escaped so a value cannot close its own quotes. Backslashes are
 * left as-is: nothing downstream unescapes this line, so escaping them would corrupt
 * literal text such as a UNC path.
 */
function sanitize(value: unknown, maxLen: number): string {
	const s = typeof value === "string" ? value : typeof value === "number" ? String(value) : "";
	return s
		.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, maxLen)
		.replace(/"/g, '\\"');
}

export function sanitizeField(value: unknown): string {
	return sanitize(value, MAX_FIELD);
}

/** Same as sanitizeField but for free-text question/todo bodies, which get a longer cap. */
export function sanitizeText(value: unknown): string {
	return sanitize(value, MAX_TEXT);
}

/** For user-typed free text (decision "other" answers, notes, edits): same rules, ~1000 char cap. */
export function sanitizeFreeText(value: unknown): string {
	return sanitize(value, MAX_FREE);
}

export function formatDecision(todoId: string, text: string, answer: string, cardIds: string[]): string {
	const cards = cardIds.map(sanitizeField).filter(Boolean);
	const tail = cards.length > 0 ? `, cards ${cards.join(",")}` : "";
	return `[canvas] decision "${sanitizeText(text)}" -> "${sanitizeField(answer)}" (todo ${sanitizeField(todoId)}${tail})`;
}

export function formatDecisionOther(todoId: string, text: string, other: string, cardIds: string[]): string {
	const cards = cardIds.map(sanitizeField).filter(Boolean);
	const tail = cards.length > 0 ? `, cards ${cards.join(",")}` : "";
	return `[canvas] decision "${sanitizeText(text)}" -> other: "${sanitizeFreeText(other)}" (todo ${sanitizeField(todoId)}${tail})`;
}

export function formatNoteCard(cardId: string, cardTitle: string, text: string): string {
	return `[canvas] note on card ${sanitizeField(cardId)} "${sanitizeField(cardTitle)}": "${sanitizeFreeText(text)}"`;
}

/** Low-key FYI for the chief of staff when a card note was delivered straight to the card's running lead instead. */
export function formatNoteCardToLead(cardId: string, cardTitle: string, text: string, leadSessionName: string): string {
	return `[canvas] note on card ${sanitizeField(cardId)} "${sanitizeField(cardTitle)}" delivered to lead ${sanitizeField(leadSessionName)}: "${sanitizeFreeText(text)}"`;
}

export function formatNoteTodo(todoId: string, todoText: string, text: string): string {
	return `[canvas] note on todo ${sanitizeField(todoId)} "${sanitizeText(todoText)}": "${sanitizeFreeText(text)}"`;
}

export function formatEditedTodo(todoId: string, oldText: string, newText: string): string {
	return `[canvas] edited todo ${sanitizeField(todoId)}: "${sanitizeText(oldText)}" -> "${sanitizeText(newText)}"`;
}

export function formatDone(todoId: string, text: string): string {
	return `[canvas] done todo ${sanitizeField(todoId)} "${sanitizeText(text)}"`;
}

export function formatReopened(todoId: string, text: string): string {
	return `[canvas] reopened todo ${sanitizeField(todoId)} "${sanitizeText(text)}"`;
}

export function formatButton(label: string, cardId: string, cardTitle: string): string {
	return `[canvas] button "${sanitizeField(label)}" on card "${sanitizeField(cardId)}" ("${sanitizeField(cardTitle)}")`;
}

/** The answer is already one-line JSON text; only the two line-separator characters JSON leaves raw need escaping. */
export function formatPageAnswered(pageId: string, title: string, answer: string, todoIds: string[], cardId: string | null): string {
	const refs = [todoIds.length > 0 ? `todo ${todoIds.map(sanitizeField).join(",")}` : "", cardId ? `card ${sanitizeField(cardId)}` : ""].filter(Boolean);
	const tail = refs.length > 0 ? ` (${refs.join(", ")})` : "";
	const json = answer.replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
	return `[canvas] page ${sanitizeField(pageId)} "${sanitizeField(title)}" answered: ${json}${tail}`;
}

export function formatEvent(event: CanvasEvent): string {
	switch (event.kind) {
		case "decision":
			return event.other
				? formatDecisionOther(event.todoId, event.text, event.answer, event.cardIds)
				: formatDecision(event.todoId, event.text, event.answer, event.cardIds);
		case "done":
			return formatDone(event.todoId, event.text);
		case "reopened":
			return formatReopened(event.todoId, event.text);
		case "button":
			return formatButton(event.label, event.cardId, event.cardTitle);
		case "note_card":
			return formatNoteCard(event.cardId, event.cardTitle, event.text);
		case "note_card_to_lead":
			return formatNoteCardToLead(event.cardId, event.cardTitle, event.text, event.leadSessionName);
		case "note_todo":
			return formatNoteTodo(event.todoId, event.todoText, event.text);
		case "edited_todo":
			return formatEditedTodo(event.todoId, event.oldText, event.newText);
		case "page_answered":
			return formatPageAnswered(event.pageId, event.title, event.answer, event.todoIds, event.cardId);
	}
}

export interface Batcher {
	add(line: string): void;
	flush(): void;
}

/**
 * Collects lines for `windowMs` after the first one, then hands them to `deliver` as ONE message.
 * One line is delivered as is; several become `[canvas] N events:` plus the lines.
 */
export function createBatcher(options: { deliver: (text: string) => void; windowMs?: number }): Batcher {
	const windowMs = options.windowMs ?? 3000;
	let lines: string[] = [];
	let timer: ReturnType<typeof setTimeout> | undefined;

	function flush(): void {
		if (timer) {
			clearTimeout(timer);
			timer = undefined;
		}
		if (lines.length === 0) return;
		const batch = lines;
		lines = [];
		const text = batch.length === 1 ? batch[0] : `[canvas] ${batch.length} events:\n${batch.join("\n")}`;
		try {
			options.deliver(text);
		} catch {
			// delivery problems must not break the UI action that caused the event
		}
	}

	return {
		add(line) {
			lines.push(line);
			if (!timer) {
				timer = setTimeout(flush, windowMs);
				timer.unref?.();
			}
		},
		flush,
	};
}
