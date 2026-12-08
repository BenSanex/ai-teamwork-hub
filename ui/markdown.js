// Minimal "safe" markdown renderer: escapes HTML first, then only ever wraps
// already-escaped text in tags we construct ourselves. The raw model text is
// never interpreted as HTML, so there is no HTML passthrough regardless of
// what the model outputs. The one exception is an image, and only in the exact
// /images/<sha256>.<ext> route form the canvas server serves, and a link to a Workhub page in the
// exact /?page=<id> form; anything else stays text.
export function escapeHtml(s) {
	return s
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

const IMAGE_RE = /!\[([^\]\n]*)\]\((\/images\/[0-9a-f]{64}\.(?:png|jpg|gif|webp))\)/g;
const PAGE_LINK_RE = /\[([^\]\n]+)\]\(\/\?page=([A-Za-z0-9_-]{1,80})\)/g;

function renderInline(escaped) {
	// Order matters: code spans first so `**not bold**` inside backticks is literal. Images are
	// pulled out of the non-code segments before bold/italic so a `*` in a caption isn't mangled;
	// the caption is already escaped, so it is safe inside the double-quoted attributes.
	return escaped
		.split(/(`[^`]+?`)/)
		.map((seg, idx) => {
			if (idx % 2 === 1) return `<code>${seg.slice(1, -1)}</code>`;
			const imgs = [];
			let out = seg.replace(IMAGE_RE, (_m, cap, src) => {
				imgs.push(`<img class="hub-img" src="${src}" alt="${cap}" title="${cap}" loading="lazy">`);
				return `\u0000${imgs.length - 1}\u0000`;
			});
			out = out.replace(PAGE_LINK_RE, (_m, label, id) => {
				imgs.push(`<a class="hub-page-link" href="/?page=${id}" data-page="${id}">${label}</a>`);
				return `\u0000${imgs.length - 1}\u0000`;
			});
			out = out.replace(/\*\*([^*]+?)\*\*/g, (_m, b) => `<strong>${b}</strong>`);
			out = out.replace(/(?<!\*)\*([^*]+?)\*(?!\*)/g, (_m, i) => `<em>${i}</em>`);
			return out.replace(/\u0000(\d+)\u0000/g, (_m, n) => imgs[Number(n)]);
		})
		.join("");
}

/** text -> safe HTML string. Supports: fenced code blocks, inline code, bold, italic, paragraphs, lists. */
export function renderMarkdown(text) {
	const escaped = escapeHtml(text ?? "");
	const lines = escaped.split("\n");
	const blocks = [];
	let i = 0;
	let para = [];

	function flushPara() {
		if (para.length === 0) return;
		blocks.push(`<p>${renderInline(para.join("\n"))}</p>`);
		para = [];
	}

	while (i < lines.length) {
		const line = lines[i];
		const fence = line.match(/^```(\w*)\s*$/);
		if (fence) {
			flushPara();
			const codeLines = [];
			i++;
			while (i < lines.length && !/^```\s*$/.test(lines[i])) {
				codeLines.push(lines[i]);
				i++;
			}
			i++; // skip closing fence
			blocks.push(`<pre><code>${codeLines.join("\n")}</code></pre>`);
			continue;
		}
		if (/^\s*[-*]\s+/.test(line)) {
			flushPara();
			const items = [];
			while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
				items.push(`<li>${renderInline(lines[i].replace(/^\s*[-*]\s+/, ""))}</li>`);
				i++;
			}
			blocks.push(`<ul>${items.join("")}</ul>`);
			continue;
		}
		if (line.trim() === "") {
			flushPara();
			i++;
			continue;
		}
		para.push(line);
		i++;
	}
	flushPara();
	return blocks.join("\n");
}
