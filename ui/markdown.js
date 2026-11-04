// Minimal "safe" markdown renderer: escapes HTML first, then only ever wraps
// already-escaped text in tags we construct ourselves. The raw model text is
// never interpreted as HTML, so there is no HTML passthrough regardless of
// what the model outputs.
export function escapeHtml(s) {
	return s
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

function renderInline(escaped) {
	// Order matters: code spans first so `**not bold**` inside backticks is literal.
	let out = escaped.replace(/`([^`]+?)`/g, (_m, code) => `<code>${code}</code>`);
	out = out.replace(/\*\*([^*]+?)\*\*/g, (_m, b) => `<strong>${b}</strong>`);
	out = out.replace(/(?<!\*)\*([^*]+?)\*(?!\*)/g, (_m, i) => `<em>${i}</em>`);
	return out;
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
