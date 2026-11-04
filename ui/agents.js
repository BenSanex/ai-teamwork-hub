// Agents panel: a live tree of subagent runs (extensions/subagent) plus a read-only transcript
// viewer. Mounted by chat.js, and under the same cross-origin constraints (see chat.js's header).

import { renderMarkdown } from "./markdown.js";

function el(tag, cls, text) {
	const e = document.createElement(tag);
	if (cls) e.className = cls;
	if (text != null) e.textContent = text;
	return e;
}

function textOf(content) {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.filter((c) => c && c.type === "text")
			.map((c) => c.text)
			.join("");
	}
	return "";
}

function resultTextOf(result) {
	if (result == null) return "(no result)";
	if (Array.isArray(result.content)) return textOf(result.content);
	try {
		return JSON.stringify(result, null, 2);
	} catch {
		return String(result);
	}
}

function summarizeArgs(args) {
	if (args === undefined) return "";
	let s;
	try {
		s = JSON.stringify(args);
	} catch {
		s = String(args);
	}
	s = s.replace(/\s+/g, " ").trim();
	return s.length > 80 ? s.slice(0, 79) + "\u2026" : s;
}

function formatElapsed(ms) {
	const safe = Number.isFinite(ms) && ms > 0 ? ms : 0;
	const s = Math.floor(safe / 1000);
	const h = Math.floor(s / 3600);
	const m = Math.floor((s % 3600) / 60);
	const sec = s % 60;
	if (h > 0) return `${h}h ${m}m`;
	if (m > 0) return `${m}m ${sec}s`;
	return `${sec}s`;
}

function timeAgo(iso) {
	if (!iso) return "";
	return `${formatElapsed(Date.now() - new Date(iso).getTime())} ago`;
}

const STATUS_ICON = { running: "\u23f3", done: "\u2713", failed: "\u2717", interrupted: "\u26a0" };

const CUSTOM_LABELS = {
	"subagent-report-up": "Progress note",
	"subagent-background-result": "Background result",
	"subagent-watchdog-alert": "Watchdog",
	"subagent-steer": "Steer",
	"subagent-restart-recovery": "Restart recovery",
};

export function renderCustomCard(customType, content) {
	const card = el("div", `chat-msg-custom chat-custom-${customType || "generic"}`);
	card.append(el("span", "chat-custom-chip", CUSTOM_LABELS[customType] || customType || "Note"));
	const body = el("div", "chat-custom-body");
	body.innerHTML = renderMarkdown(textOf(content));
	card.appendChild(body);
	return card;
}

const FINISHED_VISIBLE_MS = 15 * 60 * 1000;

export function mountAgents(opts) {
	const { container, api, renderMarkdown, onCountChange } = opts;

	container.innerHTML = "";
	const root = el("div", "chat-agents-root");

	const toolbar = el("div", "chat-agents-toolbar");
	const toggleLabel = el("label", "chat-agents-toggle");
	const toggleInput = document.createElement("input");
	toggleInput.type = "checkbox";
	toggleLabel.append(toggleInput, document.createTextNode(" show finished"));
	toolbar.appendChild(toggleLabel);

	const treeEl = el("div", "chat-agents-tree");
	const emptyEl = el("div", "chat-agents-empty", "No agents running.");
	emptyEl.hidden = true;
	root.append(toolbar, treeEl, emptyEl);

	// Viewer: an overlay filling this panel, not the whole page.
	const viewerEl = el("div", "chat-agents-viewer");
	viewerEl.hidden = true;
	const viewerHeader = el("div", "chat-agents-viewer-header");
	const viewerTitle = el("span", "chat-agents-viewer-title");
	const viewerStatus = el("span", "chat-agents-viewer-status");
	const viewerElapsed = el("span", "chat-agents-viewer-elapsed");
	const closeBtn = el("button", "chat-agents-close", "\u2715");
	closeBtn.type = "button";
	closeBtn.title = "Close";
	viewerHeader.append(viewerTitle, viewerStatus, viewerElapsed, closeBtn);

	const viewerTask = document.createElement("details");
	viewerTask.className = "chat-agents-details chat-agents-task";
	const viewerTaskSummary = document.createElement("summary");
	viewerTaskSummary.textContent = "Task";
	const viewerTaskPre = el("pre", "chat-agents-pre");
	viewerTask.append(viewerTaskSummary, viewerTaskPre);

	const viewerReasonEl = el("div", "chat-agents-viewer-reason");
	viewerReasonEl.hidden = true;
	const viewerTruncatedEl = el("div", "chat-agents-viewer-truncated", "(older entries not shown)");
	viewerTruncatedEl.hidden = true;
	const viewerBody = el("div", "chat-agents-viewer-body");

	const viewerFooter = el("div", "chat-agents-viewer-footer");
	const steerInput = document.createElement("textarea");
	steerInput.className = "chat-agents-steer-input";
	steerInput.placeholder = "Steer this lead\u2026";
	steerInput.rows = 2;
	const steerBtn = el("button", "chat-btn", "Steer");
	steerBtn.type = "button";
	const abortBtn = el("button", "chat-btn chat-btn-stop", "Abort");
	abortBtn.type = "button";
	const steerStatus = el("span", "chat-agents-steer-status");
	viewerFooter.append(steerInput, steerBtn, abortBtn, steerStatus);

	viewerEl.append(viewerHeader, viewerTask, viewerReasonEl, viewerTruncatedEl, viewerBody, viewerFooter);
	root.appendChild(viewerEl);
	container.appendChild(root);

	let allRuns = [];
	let showFinished = false;
	let tickTimer = null;
	const elapsedEls = new Map(); // id -> { el, noteEl, run }

	// ---------- tree ----------

	function passesFilter(r) {
		if (showFinished || r.status === "running") return true;
		if (!r.finishedAt) return false;
		const age = Date.now() - new Date(r.finishedAt).getTime();
		return Number.isFinite(age) && age < FINISHED_VISIBLE_MS;
	}

	function buildForest(runs) {
		const ids = new Set(runs.map((r) => r.id));
		const childrenMap = new Map();
		const roots = [];
		for (const r of runs) {
			const parent = r.parentRunId && ids.has(r.parentRunId) ? r.parentRunId : null;
			if (parent === null) {
				roots.push(r);
			} else {
				if (!childrenMap.has(parent)) childrenMap.set(parent, []);
				childrenMap.get(parent).push(r);
			}
		}
		const byStart = (a, b) => (a.startedAt < b.startedAt ? -1 : 1);
		roots.sort(byStart);
		for (const list of childrenMap.values()) list.sort(byStart);
		return { roots, childrenMap };
	}

	function noteLineText(run) {
		if (run.lastNote) return `note ${timeAgo(run.lastNoteAt)}: ${run.lastNote}`;
		if (run.lastToolCall) return run.lastToolCall;
		return "";
	}

	function renderRow(run, depth) {
		const row = el("div", `chat-agents-row${run.tier === "lead" ? " chat-agents-lead" : ""}`);
		row.style.paddingLeft = `${depth * 16 + 8}px`;
		const nameLine = el("div", "chat-agents-name-line");
		nameLine.append(
			el("span", `chat-agents-icon${run.status === "running" ? " chat-agents-spin" : ""}`, STATUS_ICON[run.status] || "?"),
			el("span", "chat-agents-name", run.name),
			el("span", "chat-agents-tag", `${run.agent} \u00b7 ${run.tier}`),
		);
		const elapsedSpan = el("span", "chat-agents-elapsed", "");
		nameLine.appendChild(elapsedSpan);
		const noteLine = el("div", "chat-agents-note", noteLineText(run));
		row.append(nameLine, noteLine);
		row.addEventListener("click", () => open(run.id));
		elapsedEls.set(run.id, { el: elapsedSpan, noteEl: noteLine, run });
		return row;
	}

	function renderTree() {
		treeEl.innerHTML = "";
		elapsedEls.clear();
		const filtered = allRuns.filter(passesFilter);
		emptyEl.hidden = filtered.length > 0;
		treeEl.hidden = filtered.length === 0;
		if (filtered.length > 0) {
			const { roots, childrenMap } = buildForest(filtered);
			const append = (run, depth) => {
				treeEl.appendChild(renderRow(run, depth));
				for (const child of childrenMap.get(run.id) || []) append(child, depth + 1);
			};
			for (const run of roots) append(run, 0);
		}
		tickElapsed();
		ensureTicking();
	}
	toggleInput.addEventListener("change", () => {
		showFinished = toggleInput.checked;
		renderTree();
	});

	function tickElapsed() {
		for (const { el: span, noteEl, run } of elapsedEls.values()) {
			const end = run.finishedAt ? new Date(run.finishedAt).getTime() : Date.now();
			span.textContent = formatElapsed(end - new Date(run.startedAt).getTime());
			if (run.lastNote) noteEl.textContent = noteLineText(run);
		}
		if (viewerRunId && viewerLastRun) {
			const end = viewerLastRun.finishedAt ? new Date(viewerLastRun.finishedAt).getTime() : Date.now();
			viewerElapsed.textContent = formatElapsed(end - new Date(viewerLastRun.startedAt).getTime());
		}
	}
	function ensureTicking() {
		const anyRunning = allRuns.some((r) => r.status === "running") || (viewerLastRun && viewerLastRun.status === "running");
		if (anyRunning && !tickTimer) tickTimer = setInterval(tickElapsed, 1000);
		if (!anyRunning && tickTimer) {
			clearInterval(tickTimer);
			tickTimer = null;
		}
	}

	// ---------- viewer ----------

	let viewerRunId = null;
	let viewerLastRun = null;
	let viewerOffset = null; // null = not yet fetched (first read)
	let viewerResultMap = new Map();
	let viewerPendingTool = new Map();
	let pollTimer = null;
	let didFinalPoll = false;
	// Bumped on open()/closeViewer() so an in-flight poll can tell it has been superseded, even if
	// the viewer was closed and reopened on the same run id.
	let viewerEpoch = 0;

	function setViewerRun(run) {
		if (!run) return;
		viewerLastRun = run;
		viewerTitle.textContent = run.name;
		viewerStatus.textContent = run.status;
		viewerStatus.className = `chat-agents-viewer-status chat-agents-status-${run.status}`;
		viewerTaskPre.textContent = run.task;
		steerInput.hidden = !run.canSteer;
		steerBtn.hidden = !run.canSteer;
		abortBtn.hidden = !run.canAbort;
		viewerFooter.hidden = !run.canSteer && !run.canAbort;
		ensureTicking();
	}

	function isAtBottom() {
		return viewerBody.scrollHeight - viewerBody.scrollTop - viewerBody.clientHeight < 40;
	}

	function renderDetails(label, text) {
		const d = document.createElement("details");
		d.className = "chat-agents-details";
		const s = document.createElement("summary");
		s.textContent = label;
		d.append(s, el("pre", "chat-agents-pre", text));
		return d;
	}

	function renderToolDetails(name, args, result) {
		const d = document.createElement("details");
		d.className = "chat-agents-details";
		const s = document.createElement("summary");
		s.textContent = args !== undefined ? `${name}(${summarizeArgs(args)})` : name || "tool";
		const pre = el("pre", result && result.isError ? "chat-tool-error" : null, result ? resultTextOf(result) : "(pending\u2026)");
		d.append(s, pre);
		return d;
	}

	function renderToolCallBlock(name, args, toolCallId) {
		const existing = viewerResultMap.get(toolCallId);
		const block = renderToolDetails(name, args, existing);
		if (!existing) viewerPendingTool.set(toolCallId, block.querySelector("pre"));
		return block;
	}

	function renderMessageNodes(m) {
		if (m.role === "user") {
			const div = el("div", "chat-msg chat-msg-user");
			div.innerHTML = renderMarkdown(textOf(m.content));
			return [div];
		}
		if (m.role === "assistant") {
			const nodes = [];
			for (const b of Array.isArray(m.content) ? m.content : []) {
				if (!b || typeof b !== "object") continue;
				if (b.type === "text" && b.text) {
					const div = el("div", "chat-msg chat-msg-assistant");
					div.innerHTML = renderMarkdown(b.text);
					nodes.push(div);
				} else if (b.type === "thinking") {
					nodes.push(renderDetails("thinking", b.thinking || ""));
				} else if (b.type === "toolCall") {
					nodes.push(renderToolCallBlock(b.name, b.arguments, b.id));
				}
			}
			return nodes;
		}
		if (m.role === "toolResult") {
			return [renderToolDetails(m.toolName || "tool", undefined, m)];
		}
		if (m.role === "bashExecution") {
			return [renderToolDetails("bash", m.command, { content: [{ type: "text", text: m.output }] })];
		}
		if (m.role === "custom") {
			if (m.display === false) return [];
			return [renderCustomCard(m.customType, m.content)];
		}
		return [];
	}

	function appendMessages(messages) {
		for (const m of messages) {
			if (m.role === "toolResult" && m.toolCallId) {
				viewerResultMap.set(m.toolCallId, m);
				const pre = viewerPendingTool.get(m.toolCallId);
				if (pre) {
					pre.textContent = resultTextOf(m);
					if (m.isError) pre.classList.add("chat-tool-error");
					viewerPendingTool.delete(m.toolCallId);
					continue;
				}
			}
			for (const node of renderMessageNodes(m)) viewerBody.appendChild(node);
		}
	}

	function appendAndMaybeScroll(messages) {
		const pinned = isAtBottom();
		appendMessages(messages);
		if (pinned) viewerBody.scrollTop = viewerBody.scrollHeight;
	}

	function transcriptUrl(id, offset) {
		const base = `/api/agents/transcript?id=${encodeURIComponent(id)}`;
		return offset == null ? base : `${base}&from=${offset}`;
	}

	function applyTranscript(data) {
		setViewerRun(data.run);
		viewerTruncatedEl.hidden = !data.truncated;
		if (!data.available) {
			viewerReasonEl.hidden = false;
			viewerReasonEl.textContent = data.reason || "transcript unavailable";
			return;
		}
		viewerReasonEl.hidden = true;
		viewerOffset = data.offset;
		appendAndMaybeScroll(data.messages);
	}

	function scheduleNextPoll(isRunning, wasRunning) {
		if (isRunning) {
			pollTimer = setTimeout(poll, 1500);
			return;
		}
		if (wasRunning && !didFinalPoll) {
			didFinalPoll = true;
			pollTimer = setTimeout(poll, 1500);
		}
	}

	async function poll() {
		if (!viewerRunId) return;
		const idAtStart = viewerRunId;
		const epochAtStart = viewerEpoch;
		const wasRunning = viewerLastRun ? viewerLastRun.status === "running" : true;
		let data;
		try {
			data = await api(transcriptUrl(idAtStart, viewerOffset));
		} catch (e) {
			if (viewerEpoch !== epochAtStart) return;
			viewerReasonEl.hidden = false;
			viewerReasonEl.textContent = e.message;
			scheduleNextPoll(false, wasRunning);
			return;
		}
		if (viewerEpoch !== epochAtStart) return;
		applyTranscript(data);
		didFinalPoll = false;
		const isRunning = viewerLastRun ? viewerLastRun.status === "running" : false;
		scheduleNextPoll(isRunning, wasRunning);
	}

	function open(id) {
		viewerEpoch++;
		viewerRunId = id;
		viewerOffset = null;
		viewerResultMap = new Map();
		viewerPendingTool = new Map();
		didFinalPoll = false;
		viewerBody.innerHTML = "";
		viewerReasonEl.hidden = true;
		viewerTruncatedEl.hidden = true;
		viewerEl.hidden = false;
		container.classList.add("chat-agents-viewing");
		const found = allRuns.find((r) => r.id === id);
		if (found) setViewerRun(found);
		if (pollTimer) {
			clearTimeout(pollTimer);
			pollTimer = null;
		}
		poll();
	}
	function closeViewer() {
		viewerEpoch++;
		viewerEl.hidden = true;
		container.classList.remove("chat-agents-viewing");
		viewerRunId = null;
		if (pollTimer) {
			clearTimeout(pollTimer);
			pollTimer = null;
		}
	}
	closeBtn.addEventListener("click", closeViewer);
	document.addEventListener("keydown", (ev) => {
		if (ev.key === "Escape" && !viewerEl.hidden) closeViewer();
	});

	steerBtn.addEventListener("click", async () => {
		const text = steerInput.value.trim();
		if (!text || !viewerRunId) return;
		steerBtn.disabled = true;
		steerStatus.className = "chat-agents-steer-status";
		steerStatus.textContent = "";
		try {
			await api("/api/agents/steer", { method: "POST", body: JSON.stringify({ id: viewerRunId, message: text }) });
			steerInput.value = "";
			steerStatus.textContent = "sent";
			steerStatus.className = "chat-agents-steer-status chat-ok";
		} catch (e) {
			steerStatus.textContent = e.message;
			steerStatus.className = "chat-agents-steer-status chat-bad";
		} finally {
			steerBtn.disabled = false;
		}
	});
	abortBtn.addEventListener("click", async () => {
		if (!viewerRunId || !confirm("Abort this run?")) return;
		abortBtn.disabled = true;
		try {
			await api("/api/agents/abort", { method: "POST", body: JSON.stringify({ id: viewerRunId }) });
		} catch (e) {
			steerStatus.textContent = e.message;
			steerStatus.className = "chat-agents-steer-status chat-bad";
		} finally {
			abortBtn.disabled = false;
		}
	});

	// ---------- public API ----------

	function update(runs) {
		allRuns = runs;
		renderTree();
		if (onCountChange) onCountChange(allRuns.filter((r) => r.status === "running").length);
		if (viewerRunId) {
			const found = allRuns.find((r) => r.id === viewerRunId);
			if (found) setViewerRun(found);
		}
	}

	return { update, open, close: closeViewer };
}
