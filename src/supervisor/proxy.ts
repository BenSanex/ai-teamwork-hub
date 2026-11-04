// Reverse proxy from the public port to the child canvas server, with "/" HTML injection
// (restart button + token meta) and a 503 status-page fallback when the host isn't up.
import * as http from "node:http";
import type { ChildManager } from "./child.ts";
import { renderStatusPage } from "./assets.ts";
import { tokenMatches } from "./token.ts";

export interface ProxyOptions {
	canvasPort: number;
	child: ChildManager;
	getToken: () => string | null;
}

const HOP_BY_HOP_HEADERS = ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"];
const MAX_BUFFERED_HTML_BYTES = 8 * 1024 * 1024;

function stripHopByHop(headers: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
	const out: http.OutgoingHttpHeaders = { ...headers };
	for (const h of HOP_BY_HOP_HEADERS) delete out[h];
	return out;
}

function sendJsonError(res: http.ServerResponse, status: number, error: string): void {
	const body = JSON.stringify({ ok: false, error });
	res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(body) });
	res.end(body);
}

/** Host down: the status page (with Restart) for the Workhub page itself, 502 for anything else. */
function sendDown(res: http.ServerResponse, isRootGet: boolean, tokenOk: boolean, token: string | null): void {
	if (isRootGet && tokenOk) {
		const body = renderStatusPage(token!);
		res.writeHead(503, {
			"Content-Type": "text/html; charset=utf-8",
			"Content-Length": Buffer.byteLength(body),
			"Cache-Control": "no-store",
			"X-Content-Type-Options": "nosniff",
			"Referrer-Policy": "no-referrer",
			"Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
		});
		res.end(body);
		return;
	}
	sendJsonError(res, 502, "workhub host not running");
}

export function proxyRequest(req: http.IncomingMessage, res: http.ServerResponse, opts: ProxyOptions): void {
	const status = opts.child.status();
	const token = opts.getToken();
	const url = new URL(req.url ?? "/", "http://localhost");
	const isRootGet = (req.method ?? "GET") === "GET" && url.pathname === "/";
	const tokenOk = token !== null && tokenMatches(url.searchParams.get("t"), token);

	// Draining still serves: an idle-gated restart can wait a long time for the agent to finish.
	if (status.state !== "running" && status.state !== "draining") return sendDown(res, isRootGet, tokenOk, token);

	const headers: http.OutgoingHttpHeaders = { ...req.headers };
	headers.host = `127.0.0.1:${opts.canvasPort}`;
	if (headers.origin) headers.origin = `http://127.0.0.1:${opts.canvasPort}`;
	delete headers.referer;
	for (const h of HOP_BY_HOP_HEADERS) delete headers[h];
	if (isRootGet) delete headers["accept-encoding"];

	const upstreamReq = http.request(
		{ host: "127.0.0.1", port: opts.canvasPort, method: req.method, path: req.url, headers },
		(upstreamRes) => {
			upstreamRes.on("error", () => res.destroy());
			upstreamRes.on("aborted", () => res.destroy());
			const wantsInjection =
				isRootGet &&
				upstreamRes.statusCode === 200 &&
				String(upstreamRes.headers["content-type"] ?? "").includes("text/html") &&
				tokenOk;

			if (!wantsInjection) {
				// Streams as-is (the canvas /api/events SSE included): no buffering, flush headers now.
				res.writeHead(upstreamRes.statusCode ?? 502, stripHopByHop(upstreamRes.headers));
				res.flushHeaders();
				req.socket.setNoDelay(true);
				upstreamRes.pipe(res);
				return;
			}

			const chunks: Buffer[] = [];
			let bufferedBytes = 0;
			let tooLarge = false;
			upstreamRes.on("data", (chunk: Buffer) => {
				if (tooLarge) return;
				bufferedBytes += chunk.length;
				if (bufferedBytes > MAX_BUFFERED_HTML_BYTES) {
					tooLarge = true;
					upstreamRes.destroy();
					if (!res.headersSent) sendJsonError(res, 502, "upstream response too large");
					return;
				}
				chunks.push(chunk);
			});
			upstreamRes.on("end", () => {
				if (tooLarge) return;
				const injected = `<meta name="workhub-token" content="${token}"><script src="/__workhub/inject.js" defer></script></head>`;
				const html = Buffer.concat(chunks).toString("utf8").replace("</head>", injected);
				const outHeaders = stripHopByHop(upstreamRes.headers);
				delete outHeaders["content-length"];
				res.writeHead(200, outHeaders);
				res.end(html);
			});
		},
	);
	upstreamReq.on("error", () => {
		if (res.headersSent) return void res.destroy();
		sendDown(res, isRootGet, tokenOk, token);
	});
	// The browser went away (closed tab, dropped SSE): drop the upstream request too.
	res.on("close", () => {
		if (!res.writableFinished) upstreamReq.destroy();
	});
	req.pipe(upstreamReq);
}
