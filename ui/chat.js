// Shared chat widget: mounted by the host's own standalone page (same-origin) and by the
// canvas page's drawer (cross-origin, fetching this file and markdown.js from the host).
// One module, one set of bugs to fix, one place future features land.
import { escapeHtml, renderMarkdown } from "./markdown.js";
import { mountAgents, renderCustomCard } from "./agents.js";

// Mirrors the server's INIT_TRANSCRIPT_LIMIT (src/server.ts): a long-running session's transcript
// can run to thousands of messages, so only the tail is rendered up front; the rest is paged in
// on demand via "Show earlier"/"Show all". TRANSCRIPT_DOM_CAP bounds how much a long *live*
// session can grow the DOM by dropping the oldest rendered messages once it's exceeded -- they
// come back the same way, through "Show earlier".
const TRANSCRIPT_PAGE_SIZE = 150;
const TRANSCRIPT_DOM_CAP = 400;

// Clipboard-paste / drag-drop image attachments on the composer. Mirrors the server's caps
// (src/server.ts) so a rejected image is caught here with a toast instead of a round trip.
const MAX_COMPOSER_IMAGES = 5;
const MAX_COMPOSER_IMAGE_BYTES = 8 * 1024 * 1024;
const ALLOWED_IMAGE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

function el(tag, cls, text) {
	const e = document.createElement(tag);
	if (cls) e.className = cls;
	if (text != null) e.textContent = text;
	return e;
}

// Windows drive path, ~-relative path, or UNC path. Stops at whitespace/quotes/brackets so a
// path embedded in a sentence or list doesn't swallow trailing punctuation.
const LOCAL_PATH_RE = /(?:[A-Za-z]:\\|~[\\/]|\\\\(?=[^\s\\]))[^\s`"'()[\],;]*/g;
function mkPathLink(text) {
	const a = document.createElement("a");
	a.className = "local-path";
	a.href = "#";
	a.title = "Open on this PC";
	a.dataset.path = text;
	a.textContent = text;
	return a;
}
/** Walks rendered markdown output and replaces local-path text with clickable <a> nodes, in place. */
function linkifyPaths(root) {
	const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
		acceptNode(node) {
			const p = node.parentNode;
			if (!p || p.nodeName === "A" || p.nodeName === "SCRIPT" || p.nodeName === "STYLE") return NodeFilter.FILTER_REJECT;
			LOCAL_PATH_RE.lastIndex = 0;
			return LOCAL_PATH_RE.test(node.nodeValue) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
		},
	});
	const targets = [];
	let node;
	while ((node = walker.nextNode())) targets.push(node);
	targets.forEach((n) => {
		const text = n.nodeValue;
		const frag = document.createDocumentFragment();
		LOCAL_PATH_RE.lastIndex = 0;
		let last = 0;
		let m;
		while ((m = LOCAL_PATH_RE.exec(text)) !== null) {
			if (m.index > last) frag.appendChild(document.createTextNode(text.slice(last, m.index)));
			let p = m[0];
			const trail = /[.:]+$/.exec(p);
			if (trail) p = p.slice(0, p.length - trail[0].length);
			frag.appendChild(mkPathLink(p));
			if (trail) frag.appendChild(document.createTextNode(trail[0]));
			last = m.index + m[0].length;
		}
		if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
		n.parentNode.replaceChild(frag, n);
	});
}
/** renderMarkdown + assign innerHTML + linkify local paths in the result, in one step. */
function setMarkdown(target, text) {
	target.innerHTML = renderMarkdown(text);
	linkifyPaths(target);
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

/** Image blocks (pi's ImageContent: {type:"image", data, mimeType}) riding alongside text in a
 * user message's content array, both from a live send and from a reloaded transcript. */
function imagesOf(content) {
	if (!Array.isArray(content)) return [];
	return content.filter((c) => c && c.type === "image" && typeof c.data === "string" && typeof c.mimeType === "string");
}
function imageDataUrl(image) {
	return `data:${image.mimeType};base64,${image.data}`;
}

/** `result` is the ToolResultMessage shape: {content:[{type:"text",text}], details} (or a bare string). */
function resultText(result) {
	if (result == null) return "";
	if (typeof result === "string") return result;
	if (Array.isArray(result.content)) return textOf(result.content);
	try {
		return JSON.stringify(result, null, 2);
	} catch {
		return String(result);
	}
}

function summarize(value, max) {
	let s;
	if (value == null) return "";
	if (typeof value === "string") s = value;
	else {
		try {
			s = JSON.stringify(value);
		} catch {
			s = String(value);
		}
	}
	s = s.replace(/\s+/g, " ").trim();
	return s.length > max ? s.slice(0, max - 1) + "\u2026" : s;
}

function prettyJson(value) {
	if (typeof value === "string") return value;
	try {
		return JSON.stringify(value, null, 2);
	} catch {
		return String(value);
	}
}

// A tool result on a long-running command (a big grep, a full file dump) can be megabytes; left
// unbounded that's megabytes of DOM text content per block. Truncate the rendered body and let
// the user pull the rest on demand instead of paying for it on every render.
const RESULT_TRUNCATE_CHARS = 20 * 1024;
function formatKb(chars) {
	return `${(chars / 1024).toFixed(1)} KB`;
}
function formatMb(bytes) {
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Mount the chat widget into `root`. `baseUrl` is the host's base URL ("/chat" through the supervisor's public port, its origin such as "http://127.0.0.1:7790" standalone),
 * used for every API call so this works whether the page is same-origin (the host's own page) or
 * cross-origin (the canvas drawer). `isPopout` controls whether this view claims the pop-out slot
 * and whether it shows the pop-out/float controls.
 */
export function mountChat(opts) {
	const baseUrl = opts.baseUrl.replace(/\/$/, "");
	const token = opts.token;
	const isPopout = !!opts.isPopout;

	function apiUrl(p) {
		const sep = p.includes("?") ? "&" : "?";
		return `${baseUrl}${p}${sep}t=${encodeURIComponent(token)}`;
	}
	async function api(p, options = {}) {
		const headers = { ...(options.headers || {}), "X-Canvas-Host-Token": token };
		if (options.body) headers["Content-Type"] = "application/json";
		const res = await fetch(`${baseUrl}${p}`, { ...options, headers });
		if (!res.ok) {
			const body = await res.json().catch(() => ({ error: res.statusText }));
			throw new Error(body.error || `HTTP ${res.status}`);
		}
		return res.json();
	}

	opts.root.innerHTML = "";
	const widget = el("div", "chat-widget");

	const optionsBar = el("div", "chat-options-bar");
	const optionsSummary = el("button", "chat-options-summary", "\u2026");
	optionsSummary.type = "button";
	optionsSummary.title = "Model and thinking level";
	const optionsPanel = el("div", "chat-options-panel");
	optionsPanel.hidden = true;
	const modelSelect = document.createElement("select");
	modelSelect.className = "chat-options-select";
	const thinkingSelect = document.createElement("select");
	thinkingSelect.className = "chat-options-select";
	function labeledField(labelText, control) {
		const wrap = el("label", "chat-options-field");
		wrap.append(el("span", "chat-options-label", labelText), control);
		return wrap;
	}
	const defaultsRow = el("div", "chat-options-defaults");
	const defaultsText = el("span", "chat-options-defaults-text");
	const defaultsBtn = el("button", "chat-btn chat-options-default-btn", "Make default");
	defaultsBtn.type = "button";
	defaultsBtn.title = "Start new pi sessions with this model and thinking level";
	defaultsRow.append(defaultsText, defaultsBtn);
	defaultsRow.hidden = true;
	optionsPanel.append(labeledField("Model", modelSelect), labeledField("Thinking", thinkingSelect), defaultsRow);
	optionsSummary.addEventListener("click", () => {
		optionsPanel.hidden = !optionsPanel.hidden;
	});
	const agentsToggleBtn = el("button", "chat-icon-btn chat-agents-toggle-btn", "Agents");
	agentsToggleBtn.type = "button";
	const agentsBadge = el("span", "chat-agents-badge");
	agentsBadge.hidden = true;
	agentsToggleBtn.appendChild(agentsBadge);
	optionsBar.append(optionsSummary, optionsPanel, agentsToggleBtn);

	const agentsContainer = el("div", "chat-agents-container");
	agentsContainer.hidden = true;
	const agents = mountAgents({
		container: agentsContainer,
		api,
		apiUrl,
		renderMarkdown,
		onCountChange: (count) => {
			agentsBadge.hidden = count === 0;
			agentsBadge.textContent = String(count);
		},
	});
	agentsToggleBtn.addEventListener("click", () => {
		const hiding = !agentsContainer.hidden;
		agentsContainer.hidden = hiding;
		if (hiding) agents.close();
	});

	const transcriptEl = el("div", "chat-transcript");
	// stopPropagation: the canvas page has its own document-level lightbox for img.hub-img,
	// and we want exactly one overlay.
	transcriptEl.addEventListener("click", (ev) => {
		const img = ev.target instanceof Element ? ev.target.closest("img.hub-img") : null;
		if (!img) return;
		ev.stopPropagation();
		openImageOverlay(img.src, img.alt);
	});
	transcriptEl.setAttribute("aria-live", "polite");
	// Always the first child of transcriptEl: paging loads earlier messages in just above it.
	const earlierRow = el("div", "chat-earlier-row");
	earlierRow.hidden = true;
	const earlierBtn = el("button", "chat-btn", `Show ${TRANSCRIPT_PAGE_SIZE} earlier`);
	earlierBtn.type = "button";
	const showAllBtn = el("button", "chat-btn", "Show all");
	showAllBtn.type = "button";
	earlierRow.append(earlierBtn, showAllBtn);
	const queueEl = el("div", "chat-queue");
	queueEl.hidden = true;
	const composerEl = document.createElement("form");
	composerEl.className = "chat-composer";
	const composerImagesEl = el("div", "chat-composer-images");
	composerImagesEl.hidden = true;
	const inputEl = document.createElement("textarea");
	inputEl.className = "chat-input";
	inputEl.rows = 1;
	inputEl.placeholder = "Message pi\u2026";
	inputEl.title = "Enter to send, Shift+Enter for newline";
	const autocompleteEl = el("div", "chat-autocomplete");
	autocompleteEl.hidden = true;
	const controls = el("div", "chat-composer-controls");
	const viewControls = el("div", "chat-view-controls");
	const popoutBtn = el("button", "chat-icon-btn chat-popout-btn", "Pop out");
	popoutBtn.type = "button";
	popoutBtn.title = "Open chat in its own window";
	const pipBtn = el("button", "chat-icon-btn chat-pip-btn", "Float");
	pipBtn.type = "button";
	pipBtn.title = "Always on top (Picture-in-Picture)";
	pipBtn.hidden = true;
	if (!isPopout) viewControls.append(popoutBtn, pipBtn);
	const stopBtn = el("button", "chat-btn chat-btn-stop", "Stop");
	stopBtn.type = "button";
	stopBtn.hidden = true;
	const sendBtn = el("button", "chat-btn chat-btn-send", "Send");
	sendBtn.type = "submit";
	// While running, Send is replaced by both Steer and Follow-up so neither is hidden behind a toggle.
	const steerBtn = el("button", "chat-btn chat-btn-steer", "Steer");
	steerBtn.type = "button";
	steerBtn.title = "Deliver after the current tool call (Enter)";
	steerBtn.hidden = true;
	const followupBtn = el("button", "chat-btn chat-btn-followup", "Follow-up");
	followupBtn.type = "button";
	followupBtn.title = "Queue until the turn ends (Alt+Enter)";
	followupBtn.hidden = true;
	controls.append(viewControls, stopBtn, steerBtn, followupBtn, sendBtn);
	const composerHint = el("div", "chat-composer-hint", "Enter: Steer \u00b7 Alt+Enter: Follow-up");
	composerHint.hidden = true;
	composerEl.append(composerImagesEl, inputEl, autocompleteEl, controls, composerHint);
	const popoutBanner = el("div", "chat-popout-banner", "Chat is popped out in its own window.");
	popoutBanner.hidden = true;
	widget.append(optionsBar, agentsContainer, transcriptEl, queueEl, popoutBanner, composerEl);
	opts.root.appendChild(widget);

	// Modal + toast layers float above whichever page embeds this widget.
	const modalRoot = el("div", "chat-modal-root");
	modalRoot.hidden = true;
	let toastStack = null;
	document.body.appendChild(modalRoot);

	// Full-size view for a clicked image thumbnail (composer preview or transcript message).
	const imageOverlayRoot = el("div", "chat-image-overlay-root");
	imageOverlayRoot.hidden = true;
	const imageOverlayImg = document.createElement("img");
	imageOverlayImg.className = "chat-image-overlay-img";
	const imageOverlayCaption = el("div", "chat-image-overlay-caption");
	imageOverlayRoot.append(imageOverlayImg, imageOverlayCaption);
	imageOverlayRoot.addEventListener("click", () => closeImageOverlay());
	document.body.appendChild(imageOverlayRoot);
	function openImageOverlay(src, caption) {
		imageOverlayImg.src = src;
		imageOverlayCaption.textContent = caption || "";
		imageOverlayCaption.hidden = !caption;
		imageOverlayRoot.hidden = false;
	}
	function closeImageOverlay() {
		imageOverlayRoot.hidden = true;
		imageOverlayImg.src = "";
		imageOverlayCaption.textContent = "";
	}
	function onOverlayKey(ev) {
		if (ev.key === "Escape" && !imageOverlayRoot.hidden) closeImageOverlay();
	}
	document.addEventListener("keydown", onOverlayKey);
	function renderImagesRow(images) {
		const row = el("div", "chat-msg-images");
		for (const image of images) {
			const thumb = document.createElement("img");
			thumb.className = "chat-msg-image";
			thumb.src = imageDataUrl(image);
			thumb.alt = "pasted image";
			thumb.addEventListener("click", () => openImageOverlay(thumb.src));
			row.appendChild(thumb);
		}
		return row;
	}

	let isIdle = true;
	let history = [];
	let historyIndex = -1;
	let draft = "";
	let commands = [];
	let popoutOpen = false;
	let currentOptions = null;
	const MODEL_SEP = "\u0000";

	function renderOptionsSummary() {
		if (!currentOptions) {
			optionsSummary.textContent = "…";
			return;
		}
		const parts = [];
		if (currentOptions.model) parts.push(`${currentOptions.model.provider}/${currentOptions.model.id}`);
		if (currentOptions.thinkingLevel) parts.push(`thinking: ${currentOptions.thinkingLevel}`);
		optionsSummary.textContent = parts.join(" \u00b7 ") || "options";
	}
	function populateModelSelect() {
		modelSelect.innerHTML = "";
		const groups = new Map();
		for (const m of currentOptions.models) {
			if (!groups.has(m.provider)) groups.set(m.provider, []);
			groups.get(m.provider).push(m);
		}
		for (const [provider, models] of groups) {
			const group = document.createElement("optgroup");
			group.label = provider;
			for (const m of models) {
				const opt = document.createElement("option");
				opt.value = `${m.provider}${MODEL_SEP}${m.id}`;
				opt.textContent = m.name || m.id;
				if (currentOptions.model && currentOptions.model.provider === m.provider && currentOptions.model.id === m.id) opt.selected = true;
				group.appendChild(opt);
			}
			modelSelect.appendChild(group);
		}
	}
	function populateThinkingSelect() {
		thinkingSelect.innerHTML = "";
		for (const level of currentOptions.thinkingLevels) {
			const opt = document.createElement("option");
			opt.value = level;
			opt.textContent = level;
			if (currentOptions.thinkingLevel === level) opt.selected = true;
			thinkingSelect.appendChild(opt);
		}
		thinkingSelect.disabled = currentOptions.thinkingLevels.length === 0;
	}
	function applyOptions(data) {
		if (!data) return;
		currentOptions = data;
		renderOptionsSummary();
		populateModelSelect();
		populateThinkingSelect();
		renderDefaults();
	}
	function renderDefaults() {
		const d = currentOptions && currentOptions.defaults;
		defaultsRow.hidden = !d;
		if (!d) return;
		const m = currentOptions.model;
		const isDefault = !!m && d.provider === m.provider && d.model === m.id && (d.thinkingLevel || null) === (currentOptions.thinkingLevel || null);
		defaultsText.textContent = d.model ? `Default: ${d.model}${d.thinkingLevel ? " · " + d.thinkingLevel : ""}` : "No default set";
		defaultsBtn.disabled = isDefault;
		defaultsBtn.textContent = isDefault ? "This is the default" : "Make default";
	}
	defaultsBtn.addEventListener("click", async () => {
		defaultsBtn.disabled = true;
		try {
			const r = await api("/api/options", { method: "POST", body: JSON.stringify({ saveDefaults: true }) });
			if (r && r.options) applyOptions(r.options);
			toast("Saved as the default for new sessions", "info");
		} catch (e) {
			toast(e.message, "error");
			renderDefaults();
		}
	});
	modelSelect.addEventListener("change", async () => {
		const [provider, id] = modelSelect.value.split(MODEL_SEP);
		modelSelect.disabled = true;
		thinkingSelect.disabled = true;
		try {
			await api("/api/options", { method: "POST", body: JSON.stringify({ model: { provider, id } }) });
		} catch (e) {
			toast(e.message, "error");
			populateModelSelect();
		} finally {
			modelSelect.disabled = false;
			thinkingSelect.disabled = !currentOptions || currentOptions.thinkingLevels.length === 0;
		}
	});
	thinkingSelect.addEventListener("change", async () => {
		const level = thinkingSelect.value;
		thinkingSelect.disabled = true;
		try {
			await api("/api/options", { method: "POST", body: JSON.stringify({ thinkingLevel: level }) });
		} catch (e) {
			toast(e.message, "error");
			populateThinkingSelect();
		} finally {
			thinkingSelect.disabled = !currentOptions || currentOptions.thinkingLevels.length === 0;
		}
	});

	function toast(message, type = "info") {
		if (!toastStack) {
			toastStack = el("div", "chat-toast-stack");
			document.body.appendChild(toastStack);
		}
		const t = el("div", `chat-toast ${type}`, message);
		toastStack.appendChild(t);
		setTimeout(() => t.remove(), 6000);
	}

	// Local file paths (linkified in setMarkdown above) open on this PC via the host. Off-site
	// http(s) links go through the same endpoint so they open in the user's default browser instead
	// of whichever window is hosting this widget (the canvas drawer sits inside a Chrome --app
	// window; the host's own page has no browser chrome of its own either).
	function onDocClick(ev) {
		if (ev.defaultPrevented || ev.button !== 0) return;
		const target = ev.target instanceof Element ? ev.target : null;
		if (!target) return;
		const pathLink = target.closest("a.local-path");
		if (pathLink) {
			ev.preventDefault();
			openOrDownload(pathLink.dataset.path);
			return;
		}
		const a = target.closest("a[href]");
		if (!a) return;
		let url;
		try {
			url = new URL(a.href, location.href);
		} catch {
			return;
		}
		if (url.protocol !== "http:" && url.protocol !== "https:") return;
		ev.preventDefault();
		api("/api/open", { method: "POST", body: JSON.stringify({ url: url.href }) }).catch(() => window.open(url.href, "_blank", "noopener"));
	}
	// A file is downloaded through the host, so it reaches whichever browser clicked it (the board
	// over HTTPS, a phone); a folder still opens in Explorer on the host's own machine.
	async function openOrDownload(p) {
		const q = `/api/file?path=${encodeURIComponent(p)}`;
		try {
			const info = await api(`${q}&check=1`);
			if (!info.isDirectory) {
				// A navigation, not a scripted <a download> click: Firefox drops the latter once the
				// click's activation has passed the await above. The attachment header keeps the page.
				window.location.assign(apiUrl(q));
				return;
			}
		} catch (e) {
			if (!/not shareable/.test(e.message)) return toast(`can't download: ${e.message}`, "error");
		}
		api("/api/open", { method: "POST", body: JSON.stringify({ path: p }) }).catch((e) => toast(`can't open: ${e.message}`, "error"));
	}
	document.addEventListener("click", onDocClick, true);

	function scrollToBottom() {
		transcriptEl.scrollTop = transcriptEl.scrollHeight;
	}

	// Auto-grow the composer 1..6 rows; CSS max-height caps the actual rendered height and
	// switches the textarea to its own scrollbar once content exceeds that, so this never needs
	// to know the row count itself.
	function autoGrowInput() {
		inputEl.style.height = "auto";
		inputEl.style.height = `${inputEl.scrollHeight}px`;
	}
	inputEl.addEventListener("input", autoGrowInput);

	// ---------- tool / thinking blocks ----------

	// Fills a tool block's result section, truncating a large body behind a "show full" link so a
	// megabyte-sized tool result doesn't all land in the DOM just because the block is open.
	function renderResultBody(resultSection, result, isError, pending) {
		resultSection.innerHTML = "";
		resultSection.appendChild(el("h4", null, "Result"));
		const text = pending ? "(running\u2026)" : resultText(result);
		const pre = el("pre", isError ? "chat-tool-error" : null);
		if (text.length > RESULT_TRUNCATE_CHARS) {
			pre.textContent = text.slice(0, RESULT_TRUNCATE_CHARS);
			const more = el("button", "chat-block-show-full", `Show full (${formatKb(text.length)})`);
			more.type = "button";
			more.addEventListener("click", (ev) => {
				ev.stopPropagation();
				pre.textContent = text;
				more.remove();
			});
			resultSection.append(pre, more);
		} else {
			pre.textContent = text;
			resultSection.appendChild(pre);
		}
		return pre;
	}

	// Thumbnails sit between the head and the lazy body so they stay visible while the block is collapsed.
	const IMAGE_SRC_RE = /^\/images\/[0-9a-f]{64}\.(png|jpg|gif|webp)$/;
	function setToolImages(block, name, result) {
		if (block.imagesRow) {
			block.imagesRow.remove();
			block.imagesRow = null;
		}
		if (name !== "canvas_image" && name !== "canvas_screenshot") return;
		const list = result && result.details && result.details.images;
		if (!Array.isArray(list)) return;
		const row = el("div", "chat-tool-images");
		for (const item of list) {
			if (!item || typeof item.src !== "string" || !IMAGE_SRC_RE.test(item.src)) continue;
			const caption = typeof item.caption === "string" ? item.caption : "";
			const fig = el("figure", "chat-tool-figure");
			const img = document.createElement("img");
			img.className = "hub-img";
			img.src = item.src;
			img.alt = caption;
			img.title = caption;
			img.loading = "lazy";
			fig.appendChild(img);
			if (caption) fig.appendChild(el("figcaption", null, caption));
			row.appendChild(fig);
		}
		if (row.childElementCount === 0) return;
		block.imagesRow = row;
		block.firstChild.after(row);
	}

	// `opts.live` marks a block created from a streaming event (thinking_start / tool_execution_start):
	// it starts expanded with a spinner and is tracked in `liveAutoBlocks` so it auto-collapses back to
	// its one-line summary once the final answer starts streaming or the turn settles — unless the user
	// clicked it first, which sets `dataset.userToggled` and opts it out of auto-collapse for good.
	//
	// The body (args JSON + result text) is expensive to build for a tool call with large args or a
	// big result, and almost every block in a long transcript is never opened, so it's built lazily
	// on first expand instead of at render time. A live block starts open already, so it builds eagerly.
	function renderToolBlock(name, args, result, isError, pending, opts = {}) {
		const block = el("div", "chat-block chat-block-tool");
		const head = el("div", "chat-block-head");
		const caret = el("span", "chat-caret");
		caret.innerHTML = "&#9656;";
		const nameSpan = el("span", "chat-tool-name", name || "tool");
		head.append(caret, nameSpan);
		if (args !== undefined) head.append(el("span", "chat-tool-args", summarize(args, 64)));
		let spinner = null;
		if (pending) {
			spinner = el("span", "chat-spinner");
			head.append(spinner);
		}
		const body = el("div", "chat-block-body");
		block._args = args;
		block._result = result;
		block._isError = isError;
		block._pending = pending;
		block._bodyBuilt = false;
		function buildBody() {
			if (block._bodyBuilt) return;
			block._bodyBuilt = true;
			if (block._args !== undefined) {
				const argsSection = el("div", "chat-block-section");
				argsSection.append(el("h4", null, "Args"), el("pre", null, prettyJson(block._args)));
				body.appendChild(argsSection);
			}
			const resultSection = el("div", "chat-block-section");
			body.appendChild(resultSection);
			block.resultSection = resultSection;
			block.resultPre = renderResultBody(resultSection, block._result, block._isError, block._pending);
		}
		head.addEventListener("click", () => {
			if (!block.classList.contains("open")) buildBody();
			block.classList.toggle("open");
			block.dataset.userToggled = "1";
		});
		block.append(head, body);
		block.nameSpan = nameSpan;
		block.spinner = spinner;
		if (opts.live) {
			block.classList.add("open", "chat-block-live");
			buildBody();
		}
		setToolImages(block, name, result);
		return block;
	}

	function firstLine(text) {
		const line = String(text || "").split(/\n/).map((l) => l.trim()).find((l) => l) || "";
		return line.length > 140 ? line.slice(0, 139) + "…" : line;
	}
	function renderThinkingBlock(text, opts = {}) {
		const block = el("div", "chat-block chat-block-thinking");
		const head = el("div", "chat-block-head");
		const caret = el("span", "chat-caret");
		caret.innerHTML = "&#9656;";
		const nameSpan = el("span", "chat-tool-name", opts.live ? "Thinking\u2026" : "thinking");
		head.append(caret, nameSpan);
		let spinner = null;
		if (opts.live) {
			spinner = el("span", "chat-spinner");
			head.append(spinner);
		}
		head.addEventListener("click", () => {
			block.classList.toggle("open");
			block.dataset.userToggled = "1";
		});
		const body = el("div", "chat-block-body");
		const pre = el("pre", "chat-thinking-pre", text);
		body.appendChild(pre);
		block.append(head, body);
		// Collapsed, the head previews the thinking's first line (like the terminal's quiet-thinking).
		const preview = el("span", "chat-thinking-preview", firstLine(text));
		head.append(preview);
		block.thinkingPre = pre;
		block.nameSpan = nameSpan;
		block.preview = preview;
		block.spinner = spinner;
		if (opts.live) {
			block.classList.add("open", "chat-block-live");
			block.startTime = Date.now();
		}
		return block;
	}

	// Collapses a live thinking/tool block back to its one-line head summary, unless the user
	// already expanded or collapsed it by hand (dataset.userToggled), in which case we leave it alone.
	function collapseBlock(block) {
		if (block.dataset.userToggled === "1") return;
		block.classList.remove("open", "chat-block-live");
		if (block.classList.contains("chat-block-thinking") && block.nameSpan) {
			const end = block.endTime || Date.now();
			const start = block.startTime || end;
			const secs = Math.max(1, Math.round((end - start) / 1000));
			block.nameSpan.textContent = `Thought for ${secs}s`;
			if (block.preview) block.preview.textContent = firstLine(block.thinkingPre.textContent);
		}
	}
	function collapseLiveAutoBlocks() {
		for (const block of liveAutoBlocks) collapseBlock(block);
		liveAutoBlocks = [];
	}

	// ---------- static transcript (reconnect / initial load) ----------

	function resultsByCallId(messages) {
		const map = new Map();
		for (const m of messages) {
			if (m.role === "toolResult" && m.toolCallId) map.set(m.toolCallId, m);
		}
		// Results whose toolCall is in the same window render inside that call's block only.
		map.folded = new Set();
		for (const m of messages) {
			if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
			for (const b of m.content) {
				if (b && b.type === "toolCall" && map.has(b.id)) map.folded.add(b.id);
			}
		}
		return map;
	}

	function renderStaticMessage(m, resultMap) {
		if (m.role === "user") {
			const nodes = [];
			const text = textOf(m.content);
			if (text.trim().length > 0) {
				const div = el("div", "chat-msg chat-msg-user");
				setMarkdown(div, text);
				nodes.push(div);
			}
			const images = imagesOf(m.content);
			if (images.length > 0) nodes.push(renderImagesRow(images));
			return nodes;
		}
		if (m.role === "assistant") {
			const nodes = [];
			const blocks = Array.isArray(m.content) ? m.content : [];
			for (const b of blocks) {
				if (!b || typeof b !== "object") continue;
				if (b.type === "text" && b.text) {
					const div = el("div", "chat-msg chat-msg-assistant");
					setMarkdown(div, b.text);
					nodes.push(div);
				} else if (b.type === "thinking") {
					nodes.push(renderThinkingBlock(b.thinking || ""));
				} else if (b.type === "toolCall") {
					const r = resultMap.get(b.id);
					const pending = !r;
					// Still running across a reconnect (no matching toolResult in the loaded window yet):
					// show it live and tag it so a later tool_execution_end over SSE can still find it.
					const block = renderToolBlock(b.name, b.arguments, r, r ? r.isError : false, pending, { live: pending });
					if (pending) {
						block.dataset.toolCallId = b.id;
						liveAutoBlocks.push(block);
					}
					nodes.push(block);
				}
			}
			return nodes;
		}
		if (m.role === "toolResult") {
			// Normally folded into the owning assistant message's toolCall block above; rendered on
			// its own only when there is no matching toolCall in the loaded window.
			if (resultMap.folded && resultMap.folded.has(m.toolCallId)) return [];
			return [renderToolBlock(m.toolName ?? "tool", undefined, m, m.isError, false)];
		}
		if (m.role === "bashExecution") {
			return [renderToolBlock("bash", m.command, { content: [{ type: "text", text: m.output }] }, (m.exitCode ?? 0) !== 0, false)];
		}
		if (m.role === "custom") {
			if (m.display === false) return [];
			return [renderCustomCard(m.customType, m.content)];
		}
		return []; // system / branchSummary / compactionSummary: not rendered
	}

	// Each raw transcript message becomes one "group" div wrapping whatever DOM nodes it renders to
	// (zero or more). Grouping gives paging and the DOM cap a single unit to prepend/count/drop,
	// regardless of how many nodes a message expands into (an assistant message can be a text bubble
	// plus several tool/thinking blocks). `counted` mirrors the server's definition of a message for
	// the 150/400 limits: only "user"/"assistant" raw messages count; a toolResult rides with its
	// owning toolCall's group, and an orphaned toolResult/bashExecution/custom entry gets its own
	// uncounted group so it still has a slot in `renderedGroups` for bookkeeping.
	let renderedGroups = []; // { el, counted } in DOM order, not including earlierRow
	let loadedCount = 0; // counted groups currently rendered
	let totalMessages = 0; // counted messages in the whole session, per the server
	let hasMoreEarlier = false;

	function makeGroup(m, resultMap) {
		const nodes = renderStaticMessage(m, resultMap);
		if (nodes.length === 0) return null;
		const group = el("div", "chat-msg-group");
		setAnchor(group, m);
		for (const node of nodes) group.appendChild(node);
		return group;
	}
	// Stable id for jump links: "<role>:<epoch ms>", the same string the canvas stores as a
	// to-do's sourceMessageId. A message without a timestamp (a local echo) gets none yet.
	function setAnchor(group, m) {
		if (m && m.role && m.timestamp != null) group.dataset.anchor = `${m.role}:${m.timestamp}`;
	}
	function isCounted(m) {
		return m.role === "user" || m.role === "assistant";
	}
	function updateEarlierRow() {
		earlierRow.hidden = !hasMoreEarlier;
	}
	// Drops the oldest rendered groups once a long live session has rendered more than
	// TRANSCRIPT_DOM_CAP counted messages. The dropped messages are still on the server, so this
	// just reopens the "earlier" gap -- "Show earlier" fetches them back the same way it would for
	// messages that were never loaded.
	function enforceDomCap() {
		let dropped = false;
		while (loadedCount > TRANSCRIPT_DOM_CAP && renderedGroups.length > 0) {
			const oldest = renderedGroups.shift();
			oldest.el.remove();
			if (oldest.counted) loadedCount--;
			dropped = true;
		}
		if (dropped) {
			hasMoreEarlier = true;
			updateEarlierRow();
		}
	}
	// A newly-completed live message (a sent user prompt, a settled assistant message): appended at
	// the tail, growing the session total exactly as it grows on the server.
	function addLiveCountedGroup(group) {
		renderedGroups.push({ el: group, counted: true });
		loadedCount++;
		totalMessages++;
		enforceDomCap();
	}
	// An uncounted live append (a custom card): no tally change, just a slot in renderedGroups so
	// it's dropped alongside its neighbors if the DOM cap trims this stretch of the transcript.
	function addLiveUncountedGroup(groupEl) {
		renderedGroups.push({ el: groupEl, counted: false });
	}

	// Renders the initial/reconnect page: only the tail of the transcript (see INIT_TRANSCRIPT_LIMIT
	// in src/server.ts), with "Show earlier"/"Show all" above it if more precedes.
	function renderTranscript(data) {
		transcriptEl.innerHTML = "";
		renderedGroups = [];
		loadedCount = 0;
		totalMessages = data.transcriptTotal ?? data.transcript.length;
		hasMoreEarlier = !!data.transcriptHasMore;
		transcriptEl.appendChild(earlierRow);
		updateEarlierRow();
		const resultMap = resultsByCallId(data.transcript);
		for (const m of data.transcript) {
			const group = makeGroup(m, resultMap);
			if (!group) continue;
			transcriptEl.appendChild(group);
			renderedGroups.push({ el: group, counted: isCounted(m) });
			if (isCounted(m)) loadedCount++;
		}
		scrollToBottom();
		firstInitRendered = true;
		resolveReady();
		if (pendingJump) {
			const a = pendingJump;
			pendingJump = null;
			jumpTo(a);
		}
	}

	// ---------- jump to a message ----------

	let firstInitRendered = false;
	let pendingJump = null;
	let resolveReady;
	const ready = new Promise((resolve) => {
		resolveReady = resolve;
	});
	const JUMP_FUZZ_MS = 5000;
	let jumpHlTimer = null;

	function findAnchor(anchor, role, ts) {
		const groups = transcriptEl.querySelectorAll(".chat-msg-group[data-anchor]");
		let best = null;
		let bestDiff = Infinity;
		for (const g of groups) {
			const a = g.dataset.anchor;
			if (a === anchor) return g;
			if (!a.startsWith(`${role}:`)) continue;
			const diff = Math.abs(Number(a.slice(role.length + 1)) - ts);
			if (diff <= JUMP_FUZZ_MS && diff < bestDiff) {
				best = g;
				bestDiff = diff;
			}
		}
		return best;
	}
	async function jumpTo(anchor) {
		if (!firstInitRendered) {
			pendingJump = anchor;
			return;
		}
		const m = /^([^:]+):(\d+)$/.exec(String(anchor || ""));
		let target = m ? findAnchor(anchor, m[1], Number(m[2])) : null;
		if (m && !target && hasMoreEarlier) {
			await loadEarlier(true);
			target = findAnchor(anchor, m[1], Number(m[2]));
		}
		if (!target) {
			toast("That message isn't in this chat session any more.");
			return;
		}
		target.scrollIntoView({ block: "center" });
		for (const old of transcriptEl.querySelectorAll(".chat-jump-hl")) old.classList.remove("chat-jump-hl");
		target.classList.add("chat-jump-hl");
		clearTimeout(jumpHlTimer);
		jumpHlTimer = setTimeout(() => target.classList.remove("chat-jump-hl"), 2500);
	}

	// Fetches an earlier page and prepends it above whatever is currently loaded, preserving scroll
	// position so the view doesn't jump. `all` requests everything back to the start of the session.
	async function loadEarlier(all) {
		earlierBtn.disabled = true;
		showAllBtn.disabled = true;
		try {
			const qs = all ? `before=${loadedCount}` : `limit=${TRANSCRIPT_PAGE_SIZE}&before=${loadedCount}`;
			const data = await api(`/api/transcript?${qs}`);
			const resultMap = resultsByCallId(data.messages);
			const anchor = earlierRow.nextSibling;
			const prevHeight = transcriptEl.scrollHeight;
			const prevTop = transcriptEl.scrollTop;
			const newGroups = [];
			for (const m of data.messages) {
				const group = makeGroup(m, resultMap);
				if (!group) continue;
				transcriptEl.insertBefore(group, anchor);
				const counted = isCounted(m);
				newGroups.push({ el: group, counted });
				if (counted) loadedCount++;
			}
			renderedGroups = newGroups.concat(renderedGroups);
			totalMessages = data.total;
			hasMoreEarlier = data.hasMore;
			updateEarlierRow();
			transcriptEl.scrollTop = prevTop + (transcriptEl.scrollHeight - prevHeight);
		} catch (e) {
			toast(e.message, "error");
		} finally {
			earlierBtn.disabled = false;
			showAllBtn.disabled = false;
		}
	}
	earlierBtn.addEventListener("click", () => loadEarlier(false));
	showAllBtn.addEventListener("click", () => loadEarlier(true));

	// ---------- live streaming ----------

	// A message's text can arrive as more than one separate content block, split by tool calls
	// in between (interleaved-thinking / parallel-tool-use responses): "preamble, toolCall,
	// final reply" is one assistant message with two "text" blocks at different contentIndex
	// values. Each gets its own element keyed by contentIndex, appended the moment its text_start
	// fires, so it lands after whatever tool/thinking blocks are already live in the DOM instead of
	// being folded into a single reused bubble that sits above them.
	let liveTextBlocks = new Map();
	let liveBlocksByIndex = new Map();
	// All text/thinking/tool nodes for the assistant message currently streaming land in one group
	// div, same shape as a static-rendered message's group, so it finalizes into `renderedGroups`
	// (and so the DOM cap) as a single counted unit once handleMessageEnd settles it.
	let currentAssistantGroup = null;
	// Thinking/tool blocks currently expanded because they are in flight (see renderToolBlock/
	// renderThinkingBlock opts.live). Drained by collapseLiveAutoBlocks() when the final answer's
	// text starts streaming or the turn settles.
	let liveAutoBlocks = [];
	// renderMarkdown on every single text_delta is wasted work once deltas arrive faster than the
	// eye can read; re-render at most every ~100ms, plus unconditionally on message_end/settle so
	// the final text is never left stale behind the throttle.
	const TEXT_RENDER_THROTTLE_MS = 100;
	let lastTextRenderAt = 0;
	let textRenderTimer = null;

	function liveContainer() {
		if (!currentAssistantGroup) {
			currentAssistantGroup = el("div", "chat-msg-group");
			transcriptEl.appendChild(currentAssistantGroup);
		}
		return currentAssistantGroup;
	}

	function ensureLiveTextBlock(contentIndex) {
		let block = liveTextBlocks.get(contentIndex);
		if (!block) {
			const blockEl = el("div", "chat-msg chat-msg-assistant");
			liveContainer().appendChild(blockEl);
			block = { el: blockEl, text: "" };
			liveTextBlocks.set(contentIndex, block);
			// No collapse here: text can be a preamble before more tool calls. Blocks fold at
			// agent_settled, when the turn (and so the real answer) is complete.
		}
		return block;
	}
	function resetLiveAssistant() {
		liveTextBlocks = new Map();
		liveBlocksByIndex = new Map();
		if (textRenderTimer) {
			clearTimeout(textRenderTimer);
			textRenderTimer = null;
		}
	}
	function flushLiveText() {
		for (const block of liveTextBlocks.values()) setMarkdown(block.el, block.text);
		lastTextRenderAt = Date.now();
		scrollToBottom();
	}
	function scheduleTextRender() {
		const elapsed = Date.now() - lastTextRenderAt;
		if (elapsed >= TEXT_RENDER_THROTTLE_MS) {
			if (textRenderTimer) {
				clearTimeout(textRenderTimer);
				textRenderTimer = null;
			}
			flushLiveText();
		} else if (!textRenderTimer) {
			textRenderTimer = setTimeout(() => {
				textRenderTimer = null;
				flushLiveText();
			}, TEXT_RENDER_THROTTLE_MS - elapsed);
		}
	}

	function handleMessageUpdate(event) {
		const e = event.assistantMessageEvent;
		if (!e) return;
		if (e.type === "text_start") {
			ensureLiveTextBlock(e.contentIndex);
		} else if (e.type === "text_delta") {
			const block = ensureLiveTextBlock(e.contentIndex);
			block.text += e.delta;
			scheduleTextRender();
		} else if (e.type === "thinking_start") {
			const block = renderThinkingBlock("", { live: true });
			liveBlocksByIndex.set(e.contentIndex, block);
			liveAutoBlocks.push(block);
			liveContainer().appendChild(block);
			scrollToBottom();
		} else if (e.type === "thinking_delta") {
			let block = liveBlocksByIndex.get(e.contentIndex);
			if (!block) {
				block = renderThinkingBlock("", { live: true });
				liveBlocksByIndex.set(e.contentIndex, block);
				liveAutoBlocks.push(block);
				liveContainer().appendChild(block);
			}
			block.thinkingPre.textContent += e.delta;
			block.thinkingPre.scrollTop = block.thinkingPre.scrollHeight;
			scrollToBottom();
		} else if (e.type === "thinking_end") {
			const block = liveBlocksByIndex.get(e.contentIndex);
			if (block) {
				block.thinkingPre.textContent = e.content;
				block.thinkingPre.scrollTop = block.thinkingPre.scrollHeight;
				block.endTime = Date.now();
				if (block.spinner) {
					block.spinner.remove();
					block.spinner = null;
				}
				if (block.nameSpan) block.nameSpan.textContent = "Thinking";
			}
		}
	}

	function handleToolExecutionStart(event) {
		const block = renderToolBlock(event.toolName, event.args, undefined, false, true, { live: true });
		block.dataset.toolCallId = event.toolCallId;
		liveContainer().appendChild(block);
		liveAutoBlocks.push(block);
		scrollToBottom();
	}
	function findToolBlock(toolCallId) {
		return transcriptEl.querySelector(`[data-tool-call-id="${CSS.escape(toolCallId)}"]`);
	}
	function handleToolExecutionEnd(event) {
		const block = findToolBlock(event.toolCallId);
		if (!block) return;
		if (block.spinner) {
			block.spinner.remove();
			block.spinner = null;
		}
		block._result = event.result;
		block._isError = event.isError;
		block._pending = false;
		// A live block's body is always built already (it starts open), but guard anyway in case
		// that ever changes.
		if (block.resultSection) block.resultPre = renderResultBody(block.resultSection, event.result, event.isError, false);
		setToolImages(block, block.nameSpan ? block.nameSpan.textContent : "", event.result);
	}
	const seenCustomKeys = new Set();
	// Safety net: reconcile the live-streamed text blocks against the finalized message before
	// resetting. If a text block never got a live element (a dropped/missed SSE event), render it
	// here from the authoritative content instead of silently losing the reply.
	function renderMissingLiveText(message) {
		if (!message || message.role !== "assistant" || !Array.isArray(message.content)) return;
		message.content.forEach((b, index) => {
			if (!b || b.type !== "text" || !b.text) return;
			if (liveTextBlocks.has(index)) return;
			const div = el("div", "chat-msg chat-msg-assistant");
			setMarkdown(div, b.text);
			liveContainer().appendChild(div);
		});
	}
	function handleMessageEnd(event) {
		flushLiveText();
		renderMissingLiveText(event && event.message);
		resetLiveAssistant();
		const m = event && event.message;
		if (m && m.role === "assistant" && currentAssistantGroup) {
			setAnchor(currentAssistantGroup, m);
			addLiveCountedGroup(currentAssistantGroup);
			currentAssistantGroup = null;
		}
		if (m && m.role === "user" && m.timestamp != null) {
			// The local echo from doSend has no timestamp until the server confirms the message.
			const pending = transcriptEl.querySelectorAll(".chat-msg-group[data-local-user]:not([data-anchor])");
			if (pending.length > 0) setAnchor(pending[pending.length - 1], m);
		}
		if (m && m.role === "custom") {
			if (m.display === false) return;
			// Guards against a repeated message_end for the same note; a reconnect's init rebuilds
			// the transcript wholesale, so these live appends are never replayed on top of it.
			const key = `${m.customType}:${m.timestamp}`;
			if (seenCustomKeys.has(key)) return;
			seenCustomKeys.add(key);
			const group = el("div", "chat-msg-group");
			setAnchor(group, m);
			group.appendChild(renderCustomCard(m.customType, m.content));
			transcriptEl.appendChild(group);
			addLiveUncountedGroup(group);
			scrollToBottom();
		}
	}
	function handleQueueUpdate(event) {
		const items = [
			...(event?.steering ?? []).map((text) => ({ text, tag: "steer" })),
			...(event?.followUp ?? []).map((text) => ({ text, tag: "follow-up" })),
		];
		if (items.length === 0) {
			queueEl.hidden = true;
			queueEl.innerHTML = "";
			return;
		}
		queueEl.hidden = false;
		queueEl.innerHTML = "";
		const clearBtn = el("button", "chat-queue-clear", "Clear");
		clearBtn.type = "button";
		clearBtn.title = "Discard queued steer/follow-up messages (use if one looks stuck)";
		clearBtn.addEventListener("click", () => {
			api("/api/queue/clear", { method: "POST" }).catch((e) => toast(e.message, "error"));
		});
		queueEl.appendChild(clearBtn);
		for (const item of items) {
			const line = el("div", "chat-queue-item");
			line.append(el("span", `chat-queue-tag chat-queue-tag-${item.tag}`, item.tag), el("span", "chat-queue-text", summarize(item.text, 120)));
			queueEl.appendChild(line);
		}
	}
	function setRunning(running) {
		isIdle = !running;
		stopBtn.hidden = !running;
		sendBtn.hidden = running;
		steerBtn.hidden = !running;
		followupBtn.hidden = !running;
		composerHint.hidden = !running;
	}

	// ---------- extension UI dialogs ----------

	function showModal(content) {
		modalRoot.innerHTML = "";
		const modal = el("div", "chat-modal");
		modal.appendChild(content);
		modalRoot.appendChild(modal);
		modalRoot.hidden = false;
	}
	function closeModal() {
		modalRoot.hidden = true;
		modalRoot.innerHTML = "";
	}
	async function respondUi(id, body) {
		await api("/api/ui-response", { method: "POST", body: JSON.stringify({ id, ...body }) }).catch((e) => toast(e.message, "error"));
		closeModal();
	}
	function addCancelAction(content, id) {
		const actions = el("div", "chat-modal-actions");
		const cancel = el("button", "chat-btn", "Cancel");
		cancel.type = "button";
		cancel.addEventListener("click", () => respondUi(id, { cancelled: true }));
		actions.appendChild(cancel);
		content.appendChild(actions);
	}
	function handleUiRequest(req) {
		const content = document.createElement("div");
		if (req.method === "select") {
			content.innerHTML = `<h2>${escapeHtml(req.title)}</h2>`;
			const optsBox = el("div", "chat-modal-options");
			for (const option of req.options ?? []) {
				const btn = el("button", null, option);
				btn.addEventListener("click", () => respondUi(req.id, { value: option }));
				optsBox.appendChild(btn);
			}
			content.appendChild(optsBox);
			addCancelAction(content, req.id);
		} else if (req.method === "confirm") {
			content.innerHTML = `<h2>${escapeHtml(req.title)}</h2><p>${escapeHtml(req.message ?? "")}</p>`;
			const actions = el("div", "chat-modal-actions");
			const yes = el("button", "chat-btn chat-btn-send", "Confirm");
			yes.addEventListener("click", () => respondUi(req.id, { confirmed: true }));
			const no = el("button", "chat-btn", "Cancel");
			no.addEventListener("click", () => respondUi(req.id, { confirmed: false }));
			actions.append(no, yes);
			content.appendChild(actions);
		} else if (req.method === "input" || req.method === "editor") {
			content.innerHTML = `<h2>${escapeHtml(req.title)}</h2>`;
			const field = document.createElement(req.method === "editor" ? "textarea" : "input");
			if (req.method === "editor") field.rows = 8;
			field.value = req.prefill ?? "";
			field.placeholder = req.placeholder ?? "";
			content.appendChild(field);
			const actions = el("div", "chat-modal-actions");
			const cancel = el("button", "chat-btn", "Cancel");
			cancel.addEventListener("click", () => respondUi(req.id, { cancelled: true }));
			const submit = el("button", "chat-btn chat-btn-send", "OK");
			submit.addEventListener("click", () => respondUi(req.id, { value: field.value }));
			actions.append(cancel, submit);
			content.appendChild(actions);
			setTimeout(() => field.focus(), 0);
		}
		showModal(content);
	}
	function handleUiEvent(evt) {
		// setWidget is TUI chrome (status bars, the old subagent tree widget); it is not toasted.
		if (evt.method === "notify") {
			toast(evt.message, evt.notifyType ?? "info");
		} else if (evt.method === "setStatus") {
			if (evt.statusText) toast(`${evt.statusKey}: ${evt.statusText}`);
		}
	}

	// ---------- pop-out / context sync (relayed by the host; see server.ts) ----------

	function applyPopoutState(open) {
		popoutOpen = open;
		if (isPopout) return;
		popoutBanner.hidden = !open;
		composerEl.hidden = open;
		if (opts.onPopoutStateChange) opts.onPopoutStateChange(open);
	}

	// A "chat about this" click both applies locally (for an instant result on a fresh mount,
	// via opts.initialContext below) and POSTs to the host so every other connected view gets
	// it too. Both paths carry the same nonce so a view that did the local apply does not also
	// re-apply its own broadcast when it echoes back over SSE.
	let lastContextNonce = null;
	function setContext(text, nonce) {
		// Only the active composer (the pop-out if one is open, else the drawer/page) fills
		// in context; otherwise both views would stomp the same textarea.
		if (isPopout !== popoutOpen) return;
		if (nonce != null && nonce === lastContextNonce) return;
		if (nonce != null) lastContextNonce = nonce;
		inputEl.value = inputEl.value ? `${inputEl.value}\n\n${text}` : text;
		autoGrowInput();
		inputEl.focus();
		if (opts.onContextApplied) opts.onContextApplied();
	}
	if (opts.initialContext) setContext(opts.initialContext, opts.initialContextNonce);

	// ---------- SSE ----------

	// Pop-out state is driven by this connection itself opening/closing (see server.ts): no
	// separate open/close POST that a crashed or force-closed window could fail to send.
	const source = new EventSource(apiUrl(isPopout ? "/api/events?popout=1" : "/api/events"));
	source.addEventListener("init", (ev) => {
		const data = JSON.parse(ev.data);
		renderTranscript(data);
		setFooter(data);
		setRunning(!data.isIdle);
		applyPopoutState(!!data.popoutOpen);
		applyOptions(data.options);
		agents.update(data.agents || []);
		// Without this, a reload/reconnect shows no queue line until the next queue_update SSE
		// event, even if a steer/follow-up message is still (or stuck) waiting.
		handleQueueUpdate(data.queue);
	});
	source.addEventListener("options", (ev) => applyOptions(JSON.parse(ev.data)));
	source.addEventListener("agents", (ev) => agents.update(JSON.parse(ev.data).runs));
	source.addEventListener("agents_open", (ev) => {
		agentsContainer.hidden = false;
		agents.open(JSON.parse(ev.data).id);
	});
	source.addEventListener("jump_to", (ev) => jumpTo(JSON.parse(ev.data).anchor));
	source.addEventListener("message_update", (ev) => handleMessageUpdate(JSON.parse(ev.data)));
	source.addEventListener("tool_execution_start", (ev) => handleToolExecutionStart(JSON.parse(ev.data)));
	source.addEventListener("tool_execution_end", (ev) => handleToolExecutionEnd(JSON.parse(ev.data)));
	source.addEventListener("message_end", (ev) => handleMessageEnd(ev.data ? JSON.parse(ev.data) : undefined));
	source.addEventListener("queue_update", (ev) => handleQueueUpdate(JSON.parse(ev.data)));
	source.addEventListener("agent_settled", () => {
		collapseLiveAutoBlocks();
		setRunning(false);
	});
	source.addEventListener("agent_start", () => setRunning(true));
	source.addEventListener("ui_request", (ev) => handleUiRequest(JSON.parse(ev.data)));
	source.addEventListener("ui_event", (ev) => handleUiEvent(JSON.parse(ev.data)));
	source.addEventListener("host_error", (ev) => toast(JSON.parse(ev.data).message, "error"));
	source.addEventListener("popout_state", (ev) => applyPopoutState(JSON.parse(ev.data).open));
	source.addEventListener("context_set", (ev) => {
		const data = JSON.parse(ev.data);
		setContext(data.text, data.nonce);
	});
	source.onerror = () => {
		// EventSource retries automatically; a reconnect triggers a fresh "init" with the
		// authoritative transcript, so no history is lost on refresh/drop.
	};

	let footerEl = opts.footerEl || null;
	function setFooter({ model, thinkingLevel, isIdle: idle }) {
		if (!footerEl) return;
		const bits = [];
		if (model) bits.push(`<span>${escapeHtml(model.provider)}/${escapeHtml(model.id)}</span>`);
		if (thinkingLevel) bits.push(`<span>thinking: ${escapeHtml(thinkingLevel)}</span>`);
		bits.push(`<span class="${idle ? "" : "chat-bad"}">${idle ? "idle" : "running"}</span>`);
		footerEl.innerHTML = bits.join("");
	}

	// ---------- composer ----------

	// Clipboard screenshot paste / drag-and-drop image attachments. Read as data URLs so the same
	// value doubles as a <img> thumbnail src and (minus the "data:...;base64," prefix) the payload
	// sent to the server.
	let pendingImages = []; // { id, mimeType, dataUrl, bytes }
	function renderPendingImages() {
		composerImagesEl.innerHTML = "";
		composerImagesEl.hidden = pendingImages.length === 0;
		for (const image of pendingImages) {
			const thumb = el("div", "chat-composer-image");
			const imgEl = document.createElement("img");
			imgEl.src = image.dataUrl;
			imgEl.alt = "pasted image";
			imgEl.addEventListener("click", () => openImageOverlay(image.dataUrl));
			const removeBtn = el("button", "chat-composer-image-remove", "\u00d7");
			removeBtn.type = "button";
			removeBtn.title = "Remove image";
			removeBtn.addEventListener("click", (ev) => {
				ev.stopPropagation();
				pendingImages = pendingImages.filter((i) => i.id !== image.id);
				renderPendingImages();
			});
			thumb.append(imgEl, removeBtn);
			composerImagesEl.appendChild(thumb);
		}
	}
	function addImageFile(file) {
		if (pendingImages.length >= MAX_COMPOSER_IMAGES) {
			toast(`At most ${MAX_COMPOSER_IMAGES} images per message`, "warning");
			return;
		}
		if (!ALLOWED_IMAGE_MIME_TYPES.has(file.type)) {
			toast(`Unsupported image type: ${file.type || "unknown"}`, "warning");
			return;
		}
		if (file.size > MAX_COMPOSER_IMAGE_BYTES) {
			toast(`Image too large (max ${formatMb(MAX_COMPOSER_IMAGE_BYTES)})`, "warning");
			return;
		}
		const reader = new FileReader();
		reader.onload = () => {
			pendingImages.push({ id: crypto.randomUUID(), mimeType: file.type, dataUrl: reader.result, bytes: file.size });
			renderPendingImages();
		};
		reader.onerror = () => toast("Failed to read image", "error");
		reader.readAsDataURL(file);
	}
	inputEl.addEventListener("paste", (ev) => {
		const items = ev.clipboardData && ev.clipboardData.items;
		if (!items) return;
		const files = [];
		for (const item of items) {
			if (item.kind === "file" && ALLOWED_IMAGE_MIME_TYPES.has(item.type)) {
				const file = item.getAsFile();
				if (file) files.push(file);
			}
		}
		if (files.length === 0) return; // plain text paste: let the default behavior run
		ev.preventDefault();
		for (const file of files) addImageFile(file);
	});
	composerEl.addEventListener("dragover", (ev) => {
		if (ev.dataTransfer && Array.from(ev.dataTransfer.items || []).some((i) => i.kind === "file")) ev.preventDefault();
	});
	composerEl.addEventListener("drop", (ev) => {
		const files = ev.dataTransfer && ev.dataTransfer.files;
		if (!files || files.length === 0) return;
		ev.preventDefault();
		for (const file of files) {
			if (file.type.startsWith("image/")) addImageFile(file);
		}
	});

	api("/api/commands")
		.then((list) => {
			commands = list;
		})
		.catch(() => {});

	// Slash-command list, as in pi's TUI: Up/Down move the highlight, Tab completes it, Enter
	// completes while the typed text is only part of a name (and sends once it is a whole one),
	// Esc closes the list. "/stand" also finds "/skill:standup".
	let acMatches = [];
	let acIndex = 0;
	function closeAutocomplete() {
		autocompleteEl.hidden = true;
		acMatches = [];
	}
	function acceptAutocomplete(c) {
		inputEl.value = `/${c.name} `;
		autoGrowInput();
		closeAutocomplete();
		inputEl.focus();
	}
	function highlightAutocomplete(i) {
		acIndex = (i + acMatches.length) % acMatches.length;
		autocompleteEl.querySelectorAll(".chat-autocomplete-item").forEach((node, n) => {
			node.classList.toggle("selected", n === acIndex);
			if (n === acIndex) node.scrollIntoView({ block: "nearest" });
		});
	}
	function updateAutocomplete() {
		const value = inputEl.value;
		if (!value.startsWith("/") || /\s/.test(value)) {
			closeAutocomplete();
			return;
		}
		const prefix = value.slice(1).toLowerCase();
		const matches = commands.filter((c) => {
			const name = c.name.toLowerCase();
			return name.startsWith(prefix) || (name.startsWith("skill:") && name.slice(6).startsWith(prefix));
		});
		if (matches.length === 0) {
			closeAutocomplete();
			return;
		}
		const keep = acMatches[acIndex]?.name;
		acMatches = matches;
		autocompleteEl.innerHTML = "";
		for (const c of matches) {
			const item = el("div", "chat-autocomplete-item");
			item.append(el("span", "chat-autocomplete-name", `/${c.name}`));
			if (c.description) item.append(el("span", "chat-autocomplete-desc", c.description));
			item.title = c.description || "";
			// mousedown, not click: keep the focus in the composer.
			item.addEventListener("mousedown", (ev) => {
				ev.preventDefault();
				acceptAutocomplete(c);
			});
			autocompleteEl.appendChild(item);
		}
		autocompleteEl.hidden = false;
		const kept = matches.findIndex((c) => c.name === keep);
		highlightAutocomplete(kept >= 0 ? kept : 0);
	}
	inputEl.addEventListener("input", updateAutocomplete);
	inputEl.addEventListener("blur", closeAutocomplete);
	inputEl.addEventListener("keydown", (ev) => {
		if (!autocompleteEl.hidden && acMatches.length > 0 && !ev.isComposing) {
			if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
				ev.preventDefault();
				highlightAutocomplete(acIndex + (ev.key === "ArrowDown" ? 1 : -1));
				return;
			}
			if (ev.key === "Tab" && !ev.shiftKey) {
				ev.preventDefault();
				acceptAutocomplete(acMatches[acIndex]);
				return;
			}
			if (ev.key === "Escape") {
				ev.preventDefault();
				closeAutocomplete();
				return;
			}
			if (ev.key === "Enter" && !ev.shiftKey) {
				const typed = inputEl.value.slice(1);
				if (!commands.some((c) => c.name === typed)) {
					ev.preventDefault();
					acceptAutocomplete(acMatches[acIndex]);
					return;
				}
			}
		}
		if (ev.key === "Enter" && !ev.shiftKey) {
			ev.preventDefault();
			if (isIdle) {
				doSend("send");
			} else if (ev.altKey || ev.ctrlKey) {
				doSend("followup");
			} else {
				doSend("steer");
			}
			return;
		}
		if (ev.key === "Escape") {
			if (!isIdle) {
				ev.preventDefault();
				api("/api/abort", { method: "POST" }).catch((e) => toast(e.message, "error"));
			}
			return;
		}
		if (ev.key === "ArrowUp" && inputEl.selectionStart === 0) {
			if (historyIndex === -1) draft = inputEl.value;
			if (historyIndex < history.length - 1) {
				historyIndex++;
				inputEl.value = history[history.length - 1 - historyIndex];
				autoGrowInput();
			}
			ev.preventDefault();
		}
		if (ev.key === "ArrowDown" && inputEl.selectionStart === inputEl.value.length) {
			if (historyIndex > 0) {
				historyIndex--;
				inputEl.value = history[history.length - 1 - historyIndex];
				autoGrowInput();
			} else if (historyIndex === 0) {
				historyIndex = -1;
				inputEl.value = draft;
				autoGrowInput();
			}
			ev.preventDefault();
		}
	});
	async function doSend(mode) {
		const text = inputEl.value;
		if (text.trim().length === 0 && pendingImages.length === 0) return;
		const images = pendingImages.map((img) => ({ data: img.dataUrl.slice(img.dataUrl.indexOf(",") + 1), mimeType: img.mimeType }));
		history.push(text);
		historyIndex = -1;
		draft = "";
		inputEl.value = "";
		autoGrowInput();
		closeAutocomplete();
		pendingImages = [];
		renderPendingImages();

		if (mode !== "send") {
			try {
				await api("/api/prompt", { method: "POST", body: JSON.stringify({ text, mode, images }) });
			} catch (e) {
				toast(e.message, "error");
			}
			return;
		}
		const group = el("div", "chat-msg-group");
		group.dataset.localUser = "1";
		if (text.trim().length > 0) {
			const bubble = el("div", "chat-msg chat-msg-user");
			setMarkdown(bubble, text);
			group.appendChild(bubble);
		}
		if (images.length > 0) group.appendChild(renderImagesRow(images));
		transcriptEl.appendChild(group);
		addLiveCountedGroup(group);
		scrollToBottom();
		setRunning(true);
		try {
			await api("/api/prompt", { method: "POST", body: JSON.stringify({ text, mode: "send", images }) });
		} catch (e) {
			toast(e.message, "error");
			setRunning(false);
		}
	}
	composerEl.addEventListener("submit", (ev) => {
		ev.preventDefault();
		doSend("send");
	});
	stopBtn.addEventListener("click", () => {
		api("/api/abort", { method: "POST" }).catch((e) => toast(e.message, "error"));
	});
	steerBtn.addEventListener("click", () => doSend("steer"));
	followupBtn.addEventListener("click", () => doSend("followup"));

	// ---------- pop-out window + Document Picture-in-Picture ----------

	if (!isPopout) {
		popoutBtn.addEventListener("click", () => {
			window.open(`${baseUrl}/?t=${encodeURIComponent(token)}`, "pi-chat-popout", "width=720,height=720");
		});
		if (typeof documentPictureInPicture !== "undefined" && documentPictureInPicture) {
			pipBtn.hidden = false;
			pipBtn.addEventListener("click", async () => {
				try {
					const pipWindow = await documentPictureInPicture.requestWindow({ width: 420, height: 640 });
					for (const sheet of document.styleSheets) {
						try {
							const link = document.createElement("link");
							link.rel = "stylesheet";
							link.href = sheet.href || "";
							if (link.href) pipWindow.document.head.appendChild(link);
						} catch {
							// cross-origin stylesheet access can throw; skip it
						}
					}
					pipWindow.document.body.style.margin = "0";
					pipWindow.document.body.appendChild(widget);
					pipWindow.addEventListener("pagehide", () => {
						opts.root.appendChild(widget);
					});
				} catch (e) {
					toast("Picture-in-Picture failed: " + e.message, "error");
				}
			});
		}
	}

	return {
		setContext,
		jumpTo,
		openAgent(id) {
			agentsContainer.hidden = false;
			agents.open(id);
		},
		ready,
		destroy() {
			clearTimeout(jumpHlTimer);
			source.close();
			document.removeEventListener("click", onDocClick, true);
			modalRoot.remove();
			imageOverlayRoot.remove();
			document.removeEventListener("keydown", onOverlayKey);
			if (toastStack) toastStack.remove();
		},
	};
}
