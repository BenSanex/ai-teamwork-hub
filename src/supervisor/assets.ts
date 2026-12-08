// HTML and client scripts the supervisor serves: the admin status page (also reused as the 503
// fallback when the host is down), the remote sign-in page, /__workhub/admin.js, and
// /__workhub/inject.js (injected into the proxied Workhub canvas page).

export interface PageOptions {
	/** Remote listener only: render the Sign out control. */
	signOut: boolean;
}

export function renderStatusPage(opts: PageOptions = { signOut: false }): string {
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Workhub supervisor</title>
<style>
body { font-family: system-ui, sans-serif; background: #111; color: #eee; margin: 0; padding: 24px; }
h1 { font-size: 18px; margin: 0 0 16px; }
dl { display: grid; grid-template-columns: max-content 1fr; gap: 4px 16px; margin: 0 0 20px; }
dt { color: #999; }
dd { margin: 0; font-family: ui-monospace, monospace; }
button { font: inherit; padding: 6px 14px; margin-right: 8px; cursor: pointer; }
pre#logs { background: #000; color: #0f0; padding: 12px; height: 320px; overflow: auto; white-space: pre-wrap; font-size: 12px; }
</style>
</head>
<body>
<h1>Workhub supervisor</h1>
<dl id="fields"></dl>
<button type="button" id="restart-btn">Restart</button>
<button type="button" id="force-restart-btn">Force restart</button>${
		opts.signOut ? `
<form method="post" action="/__workhub/logout" style="display:inline"><button type="submit">Sign out</button></form>` : ""
	}
<pre id="logs"></pre>
<script src="/__workhub/admin.js" defer></script>
</body>
</html>
`;
}

export const ADMIN_JS = `
(function () {
	function fieldRow(label, value) {
		const dt = document.createElement("dt");
		dt.textContent = label;
		const dd = document.createElement("dd");
		dd.textContent = value;
		return [dt, dd];
	}

	async function refreshStatus() {
		try {
			const res = await fetch("/admin/status", { cache: "no-store" });
			if (!res.ok) throw new Error("status " + res.status);
			const data = await res.json();
			// Served at "/" in place of Workhub while the host was down: load Workhub once it is back.
			if (location.pathname === "/" && data.child.state === "running") return location.reload();
			const fields = document.getElementById("fields");
			fields.replaceChildren();
			const rows = [
				["State", data.child.state],
				["PID", String(data.child.pid ?? "-")],
				["Generation", String(data.child.generation)],
				["Restarts", String(data.child.restarts)],
				["Started", data.child.startedAt ?? "-"],
				["Last exit", data.child.lastExit ? JSON.stringify(data.child.lastExit) : "-"],
				["Session", data.child.sessionFile ?? "-"],
				["Last upgrade", data.child.lastUpgrade ? JSON.stringify(data.child.lastUpgrade) : "-"],
				["Public port", String(data.ports.publicPort)],
				["Canvas port", String(data.ports.canvasPort)],
				["Chat port", String(data.ports.chatPort)],
				["Agent dir", data.agentDir],
				["Log file", data.logFile],
			];
			for (const [label, value] of rows) {
				const [dt, dd] = fieldRow(label, value);
				fields.append(dt, dd);
			}
		} catch {
			// transient: leave the last known values on screen
		}
	}

	async function refreshLogs() {
		try {
			const res = await fetch("/admin/logs?n=200", { cache: "no-store" });
			if (!res.ok) throw new Error("logs " + res.status);
			const text = await res.text();
			const pre = document.getElementById("logs");
			const atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 4;
			pre.textContent = text;
			if (atBottom) pre.scrollTop = pre.scrollHeight;
		} catch {
			// transient
		}
	}

	async function doRestart(force) {
		const btn = document.getElementById(force ? "force-restart-btn" : "restart-btn");
		btn.disabled = true;
		const original = btn.textContent;
		btn.textContent = "Restarting\u2026";
		try {
			await fetch("/admin/restart", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ force: !!force }),
			});
		} finally {
			setTimeout(() => {
				btn.disabled = false;
				btn.textContent = original;
			}, 3000);
		}
	}

	document.getElementById("restart-btn").addEventListener("click", () => doRestart(false));
	document.getElementById("force-restart-btn").addEventListener("click", () => doRestart(true));

	refreshStatus();
	refreshLogs();
	setInterval(refreshStatus, 2000);
	setInterval(refreshLogs, 2000);
})();
`;

const SIGN_OUT_JS = `

		const out = document.createElement("button");
		out.type = "button";
		out.className = "icon-btn";
		out.id = "workhub-signout-btn";
		out.title = "Sign out of this browser";
		out.textContent = "Sign out";
		out.style.width = "auto";
		out.style.padding = "0 10px";
		btn.after(out);
		out.addEventListener("click", async () => {
			try {
				await fetch("/__workhub/logout", { method: "POST" });
			} finally {
				location.href = "/__workhub/login";
			}
		});`;

export function renderInjectJs(opts: PageOptions = { signOut: false }): string {
	return `
(function () {
	function addButton() {
		if (document.getElementById("workhub-restart-btn")) return document.getElementById("workhub-restart-btn");
		const tools = document.querySelector("#topbar .tools");
		if (!tools) return null;
		const btn = document.createElement("button");
		btn.type = "button";
		btn.className = "icon-btn";
		btn.id = "workhub-restart-btn";
		btn.title = "Restart the Workhub host (waits for the agent to be idle)";
		btn.textContent = "Restart";
		// .icon-btn is a fixed 34px square sized for glyphs; CSSOM styles are allowed under the page CSP.
		btn.style.width = "auto";
		btn.style.padding = "0 10px";
		const helpBtn = document.getElementById("help-btn");
		if (helpBtn && helpBtn.parentNode === tools) tools.insertBefore(btn, helpBtn);
		else tools.appendChild(btn);
		btn.addEventListener("click", onClick);${opts.signOut ? SIGN_OUT_JS : ""}
		return btn;
	}

	async function onClick() {
		if (!window.confirm("Restart the Workhub host?")) return;
		const btn = document.getElementById("workhub-restart-btn");
		btn.disabled = true;
		btn.textContent = "Restarting\u2026";
		try {
			await fetch("/admin/restart", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({}),
			});
		} catch {
			// polling below will reflect the real state regardless
		} finally {
			setTimeout(() => {
				btn.disabled = false;
			}, 5000);
		}
	}

	let knownGeneration = null;
	async function poll() {
		try {
			const res = await fetch("/health", { cache: "no-store" });
			const data = await res.json();
			if (knownGeneration === null) knownGeneration = data.child.generation;
			const btn = document.getElementById("workhub-restart-btn");
			if (btn) {
				if (data.child.state !== "running") btn.textContent = "Host: " + data.child.state;
				else if (!btn.disabled) btn.textContent = "Restart";
			}
			if (data.child.generation !== knownGeneration && data.child.state === "running") {
				location.reload();
			}
		} catch {
			// transient
		}
	}

	document.addEventListener("DOMContentLoaded", () => {
		addButton();
		setInterval(poll, 3000);
		poll();
	});
})();
`;
}

export const INJECT_JS = renderInjectJs();

/** No scripts: a plain form, so password managers offer to save the key. */
export const LOGIN_CSP = "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

function escapeHtml(text: string): string {
	return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

export function renderLoginPage(message?: string): string {
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Workhub sign-in</title>
<style>
body { font-family: system-ui, sans-serif; background: #111; color: #eee; margin: 0; display: grid; place-items: center; min-height: 100vh; }
form { display: grid; gap: 12px; width: 280px; }
h1 { font-size: 18px; margin: 0; }
input, button { font: inherit; padding: 8px 10px; }
.msg { color: #f88; margin: 0; }
</style>
</head>
<body>
<form method="post" action="/__workhub/login">
<h1>Workhub</h1>${message ? `
<p class="msg">${escapeHtml(message)}</p>` : ""}
<input type="text" name="username" autocomplete="username" value="user" readonly>
<input type="password" name="password" autocomplete="current-password" placeholder="Access key" required autofocus>
<button type="submit">Sign in</button>
</form>
</body>
</html>
`;
}
