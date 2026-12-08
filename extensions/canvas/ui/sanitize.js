// Sanitizer for Sketch sheets with format "html" or "svg". Pure string processing, no DOM:
// runs the same in the browser (dynamically imported by app.js) and in Node (imported
// directly by test/harness.ts). Output is an HTML string safe to assign to .innerHTML.
//
// Policy: an explicit tag/attribute allowlist. Anything not allowed is either dropped
// entirely (its whole subtree, for genuinely dangerous containers like <script>) or
// "unwrapped" (the tag is removed but its sanitized children are kept, for anything else
// unrecognized). Every "on*" attribute and every "style" attribute is stripped regardless
// of tag. href/src-like attributes are scheme-checked; javascript: and data: never survive.
// No external resources: there is no allowed way to reference an http(s) image, script,
// iframe, or similar. The one exception is <img> pointing at the hub's own /images/ route:
// src must match IMAGE_SRC_RE exactly or the whole tag is dropped.

const DROP_SUBTREE = new Set([
	"script", "style", "iframe", "object", "embed", "link", "meta", "base",
	"template", "noscript", "noembed", "applet", "foreignobject", "form", "input", "button",
]);

const ALLOWED_TAGS = new Set([
	"p", "br", "hr", "strong", "em", "b", "i", "u", "s", "code", "pre", "blockquote",
	"ul", "ol", "li", "h1", "h2", "h3", "h4", "h5", "h6",
	"table", "thead", "tbody", "tfoot", "tr", "th", "td", "caption",
	"a", "span", "div",
	"svg", "rect", "circle", "ellipse", "line", "polyline", "polygon", "path",
	"text", "tspan", "g", "defs", "lineargradient", "radialgradient", "stop", "marker", "symbol",
	// SMIL animation: declarative, no script surface. begin/end may name events or other
	// elements' timelines, which is harmless; on* handlers are still stripped like everywhere.
	"animate", "animatetransform", "animatemotion", "set",
]);

const VOID_TAGS = new Set(["br", "hr", "img"]);

// Same literal as IMAGE_SRC_RE in images.ts.
const IMAGE_SRC_RE = /^\/images\/[0-9a-f]{64}\.(png|jpg|gif|webp)$/;
const IMG_ATTRS = new Set(["src", "alt", "title"]);

const PRESENTATION_ATTRS = [
	"x", "y", "x1", "y1", "x2", "y2", "cx", "cy", "r", "rx", "ry", "width", "height",
	"d", "points", "fill", "stroke", "stroke-width", "stroke-linecap", "stroke-linejoin",
	"stroke-dasharray", "opacity", "fill-opacity", "stroke-opacity", "transform",
	"font-size", "font-family", "font-weight", "letter-spacing", "text-anchor", "offset", "stop-color", "stop-opacity",
	"stroke-dashoffset", "stroke-miterlimit",
];
const ANIMATION_ATTRS = [
	"attributename", "attributetype", "from", "to", "by", "values", "dur", "begin", "end",
	"repeatcount", "repeatdur", "fill", "type", "keytimes", "keysplines", "calcmode",
	"additive", "accumulate", "restart", "path", "rotate",
];

const TAG_ATTRS = {
	a: ["href", "title"],
	td: ["colspan", "rowspan"],
	th: ["colspan", "rowspan"],
	svg: ["viewbox", "width", "height", "xmlns", "preserveaspectratio"],
};
for (const tag of ["rect", "circle", "ellipse", "line", "polyline", "polygon", "path", "text", "tspan", "g", "stop", "marker", "symbol", "defs", "lineargradient", "radialgradient"]) {
	TAG_ATTRS[tag] = PRESENTATION_ATTRS;
}
for (const tag of ["animate", "animatetransform", "animatemotion", "set"]) {
	TAG_ATTRS[tag] = ANIMATION_ATTRS;
}
const GLOBAL_ATTRS = ["class"];

function attrsAllowedFor(tag) {
	return new Set([...GLOBAL_ATTRS, ...(TAG_ATTRS[tag] || [])]);
}

function escapeHtml(s) {
	return s
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}

function isSafeUrl(value) {
	return /^\s*(https?:|mailto:)/i.test(value);
}

const ATTR_RE = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*("([^"]*)"|'([^']*)'|[^\s"'=<>`]+))?/g;

function filterAttrs(tag, raw) {
	const allowed = attrsAllowedFor(tag);
	let out = "";
	ATTR_RE.lastIndex = 0;
	let m;
	while ((m = ATTR_RE.exec(raw)) !== null) {
		const name = m[1].toLowerCase();
		if (name.startsWith("on")) continue;
		if (name === "style") continue;
		if (!allowed.has(name)) continue;
		const value = m[3] !== undefined ? m[3] : m[4] !== undefined ? m[4] : m[2] !== undefined ? m[2] : "";
		if (name === "href") {
			if (!isSafeUrl(value)) continue;
		}
		if (name === "xmlns" && value !== "http://www.w3.org/2000/svg") continue;
		out += ` ${name}="${escapeHtml(value)}"`;
	}
	return out;
}

/** Sanitized <img>, or "" when src is missing or not the hub's own image route. */
function filterImg(raw) {
	let out = "";
	let hasSrc = false;
	ATTR_RE.lastIndex = 0;
	let m;
	while ((m = ATTR_RE.exec(raw)) !== null) {
		const name = m[1].toLowerCase();
		if (!IMG_ATTRS.has(name)) continue;
		const value = m[3] !== undefined ? m[3] : m[4] !== undefined ? m[4] : m[2] !== undefined ? m[2] : "";
		if (name === "src") {
			if (!IMAGE_SRC_RE.test(value)) return "";
			hasSrc = true;
		}
		out += ` ${name}="${escapeHtml(value)}"`;
	}
	return hasSrc ? `<img class="hub-img" loading="lazy"${out}>` : "";
}

// Comment, or a tag (open/close/self-closing), or a run of non-"<" text, or a lone "<".
const TOKEN_RE = /<!--[\s\S]*?-->|<\/?[a-zA-Z][a-zA-Z0-9:-]*(?:\s[^<>]*)?\/?>|[^<]+|</g;
const TAG_RE = /^<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)([^<>]*?)(\/?)>$/;

/**
 * Sanitize an HTML/SVG fragment for the Sketch panel. Returns a string safe for
 * innerHTML: disallowed tags are dropped (with their subtree, for dangerous containers)
 * or unwrapped; every attribute is allowlisted; href is restricted to http(s)/mailto.
 */
export function sanitizeFragment(input) {
	const src = String(input ?? "");
	let out = "";
	// Stack of { name, emit } where emit is false while inside a dropped or unwrapped tag
	// (dropped subtrees also skip all text/children; unwrapped tags keep their children).
	const stack = [];
	let dropDepth = 0; // >0 while inside a DROP_SUBTREE tag (by name match on the stack)

	const tokens = src.match(TOKEN_RE) || [];
	for (const token of tokens) {
		if (token === "<") {
			if (dropDepth === 0) out += "&lt;";
			continue;
		}
		if (token.startsWith("<!--")) continue; // comments: always stripped
		const m = TAG_RE.exec(token);
		if (!m) {
			if (dropDepth === 0) out += token.replace(/</g, "&lt;");
			continue;
		}
		const isClose = m[1] === "/";
		const name = m[2].toLowerCase();
		const selfClose = m[4] === "/" || VOID_TAGS.has(name);

		if (isClose) {
			// Pop the nearest matching open tag; ignore stray/mismatched closes.
			const idx = stack.map((s) => s.name).lastIndexOf(name);
			if (idx < 0) continue;
			while (stack.length > idx) {
				const top = stack.pop();
				if (top.drop) dropDepth--;
				else if (top.emit && dropDepth === 0) out += `</${top.name}>`;
			}
			continue;
		}

		if (dropDepth > 0) {
			if (!selfClose) stack.push({ name, drop: DROP_SUBTREE.has(name), emit: false });
			if (DROP_SUBTREE.has(name) && !selfClose) dropDepth++;
			continue;
		}

		if (DROP_SUBTREE.has(name)) {
			if (!selfClose) {
				stack.push({ name, drop: true, emit: false });
				dropDepth++;
			}
			continue;
		}

		if (name === "img") {
			const img = filterImg(m[3] || "");
			if (img) out += img;
			continue;
		}

		if (ALLOWED_TAGS.has(name)) {
			// Preserve the self-closing slash: in SVG foreign content, an open tag without it
			// expects a matching close tag, and would otherwise swallow following siblings.
			out += `<${name}${filterAttrs(name, m[3] || "")}${selfClose ? " /" : ""}>`;
			if (!selfClose) stack.push({ name, drop: false, emit: true });
			continue;
		}

		// Unknown tag: unwrap (drop the tag itself, keep its sanitized children).
		if (!selfClose) stack.push({ name, drop: false, emit: false });
	}
	// Close any tags left open at EOF (malformed input).
	while (stack.length) {
		const top = stack.pop();
		if (top.drop) dropDepth--;
		else if (top.emit && dropDepth === 0) out += `</${top.name}>`;
	}
	return out;
}
