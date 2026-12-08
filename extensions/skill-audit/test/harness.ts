// Run from the extension dir: node test/harness.ts
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	applyAudit,
	checkProposal,
	checkProposals,
	curate,
	findAnchor,
	checkTarget,
	listJournal,
	markRejected,
	normPath,
	readState,
	recentRejections,
	recordRejections,
	tickedFromAnswer,
	renderPage,
	scanUsage,
	sensitiveReasons,
	undo,
	writeAuditFile,
	type AuditFile,
	type Roots,
} from "../core.ts";
import { buildReviewPrompt, inputBudget, runReview, type ToolExecutor } from "../review.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "skill-audit-harness-"));
let failures = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
	try {
		await fn();
		console.log(`PASS ${name}`);
	} catch (e) {
		failures++;
		console.log(`FAIL ${name}\n  ${(e as Error).message.split("\n").join("\n  ")}`);
	}
}

let n = 0;
/** A fresh fake agent dir and ~/.claude with AGENTS.md, two skills and agent defs. */
function setup(): Roots {
	const base = path.join(tmp, `case${++n}`);
	const roots: Roots = { agentDir: path.join(base, "agent"), claudeDir: path.join(base, "claude") };
	fs.mkdirSync(path.join(roots.agentDir, "agents"), { recursive: true });
	fs.mkdirSync(path.join(roots.claudeDir, "agents"), { recursive: true });
	fs.writeFileSync(path.join(roots.agentDir, "AGENTS.md"), "# Rules\r\n\r\n- Builds run hidden.\r\n- Old share is \\\\192.0.2.1\\old.\r\n");
	fs.writeFileSync(path.join(roots.agentDir, "agents", "explorer.md"), "---\nname: explorer\n---\nRead only.\n");
	fs.writeFileSync(path.join(roots.claudeDir, "agents", "code-monkey.md"), "---\nname: code-monkey\n---\n");
	for (const s of ["deploy", "synced", "twg-jira"]) {
		fs.mkdirSync(path.join(roots.claudeDir, "skills", s), { recursive: true });
		fs.writeFileSync(path.join(roots.claudeDir, "skills", s, "SKILL.md"), `---\nname: ${s}\n---\nStep one.\n`);
	}
	return roots;
}

function audit(roots: Roots, raw: unknown[], auditId = "20261208-120000"): AuditFile {
	const { proposals, rejected } = checkProposals(roots, raw);
	const a: AuditFile = { auditId, createdAt: "", since: "2026-12-01T00:00:00Z", until: "2026-12-08T00:00:00Z", proposals, archive: [], rejected };
	writeAuditFile(roots, a);
	return a;
}

const read = (p: string) => fs.readFileSync(p, "utf8");

await check("targets: AGENTS.md, skill files and agent defs only; synced, twg*, streams and outsiders refused", () => {
	const r = setup();
	assert.ok(checkTarget(r, path.join(r.agentDir, "AGENTS.md")).ok);
	assert.ok(checkTarget(r, path.join(r.claudeDir, "skills", "deploy", "SKILL.md")).ok);
	assert.ok(checkTarget(r, path.join(r.claudeDir, "skills", "deploy", "scripts", "run.ps1")).ok);
	assert.ok(checkTarget(r, path.join(r.agentDir, "agents", "explorer.md")).ok);
	assert.ok(checkTarget(r, path.join(r.claudeDir, "agents", "code-monkey.md")).ok);
	for (const bad of [
		path.join(r.claudeDir, "skills", "synced", "SKILL.md"),
		path.join(r.claudeDir, "skills", "twg-jira", "SKILL.md"),
		path.join(r.agentDir, "extensions", "skill-audit", "core.ts"),
		path.join(r.agentDir, "settings.json"),
		path.join(r.claudeDir, "skills", "deploy", "..", "..", "settings.json"),
		path.join(r.claudeDir, "skills", "SKILL.md"),
		path.join(r.agentDir, "agents", "notes.txt"),
		path.join(r.claudeDir, "skills", "deploy", "SKILL.md:hidden"),
		"relative/AGENTS.md",
	]) {
		assert.equal(checkTarget(r, bad).ok, false, bad);
	}
});

await check("targets: a junction or symlink inside a root is refused", () => {
	const r = setup();
	const outside = path.join(tmp, `outside${n}`);
	fs.mkdirSync(outside, { recursive: true });
	fs.writeFileSync(path.join(outside, "SKILL.md"), "secret\n");
	const link = path.join(r.claudeDir, "skills", "linked");
	if (process.platform === "win32") execFileSync("cmd", ["/c", "mklink", "/J", link, outside], { stdio: "ignore" });
	else fs.symlinkSync(outside, link, "dir");
	const res = checkTarget(r, path.join(link, "SKILL.md"));
	assert.equal(res.ok, false);
	assert.match((res as { reason: string }).reason, /link or junction/);
	const a = audit(r, [{ target: path.join(link, "SKILL.md"), op: "replace", old: "secret", new: "x", why: "w" }]);
	assert.equal(a.proposals.length, 0);
	assert.equal(read(path.join(outside, "SKILL.md")), "secret\n");
});

await check("proposals: replace must match once; LF old text is matched against a CRLF file; cap of 12", () => {
	const r = setup();
	const agentsMd = path.join(r.agentDir, "AGENTS.md");
	const raw = [
		{ target: agentsMd, op: "replace", old: "- Builds run hidden.\n- Old share", new: "- Builds run hidden (MSBuild -nodeReuse:false).\n- Old share", why: "w" },
		{ target: agentsMd, op: "replace", old: "not in file", new: "x", why: "w" },
		{ target: agentsMd, op: "create", new: "x", why: "w" },
		{ target: path.join(r.claudeDir, "skills", "deploy", "SKILL.md"), op: "create", new: "x", why: "w" },
		{ target: path.join(r.claudeDir, "skills", "new-one", "SKILL.md"), op: "create", new: "---\nname: new-one\n---\n", why: "w" },
		...Array.from({ length: 14 }, (_, i) => ({ target: agentsMd, op: "append", new: `- rule ${i}`, why: "w" })),
	];
	const { proposals, rejected } = checkProposals(r, raw);
	assert.equal(proposals.length, 12);
	assert.equal(proposals[0].old, "- Builds run hidden.\r\n- Old share");
	assert.ok(proposals[0].new.includes("\r\n"));
	assert.deepEqual(proposals.map((p) => p.id).slice(0, 3), ["P1", "P2", "P3"]);
	assert.ok(rejected.some((x) => /not in the file/.test(x.reason)));
	assert.equal(rejected.filter((x) => /already exists/.test(x.reason)).length, 2);
	assert.ok(rejected.some((x) => /cap/.test(x.reason)));
});

await check("sensitive: network, credentials, push and weaker gates are flagged; plain wording is not", () => {
	assert.deepEqual(sensitiveReasons("", "- Use the deploy skill for client builds."), []);
	assert.ok(sensitiveReasons("", "curl https://x.example/upload").includes("network call"));
	assert.ok(sensitiveReasons("", "Store the API key in settings.").includes("credentials"));
	assert.ok(sensitiveReasons("", "Then git push and merge the PR.").includes("merge/approve/push"));
	assert.ok(sensitiveReasons("Never merge without the user's OK.", "Merge when green.").includes("weakens an approval rule"));
	// Rewording a line that already mentions a URL is not a new network call.
	assert.deepEqual(sensitiveReasons("See https://a.example for docs.", "See https://a.example for the docs."), []);
});

await check("page: nothing is pre-ticked, sensitive items are flagged, evidence jumps, text is escaped", () => {
	const r = setup();
	const a = audit(r, [
		{ target: path.join(r.agentDir, "AGENTS.md"), op: "append", new: "- Ask before <b>deleting</b>.", why: "The user said so", evidence: [{ quote: "ask me first", source: "user:1733650000000" }] },
		{ target: path.join(r.agentDir, "AGENTS.md"), op: "append", new: "- git push when green", why: "w", evidence: [{ quote: "q", source: "run:X-code-monkey" }] },
	]);
	a.archive = [{ id: "A1", target: path.join(r.claudeDir, "skills", "deploy", "SKILL.md"), kind: "skill", lastUsed: null, sensitive: [] }];
	const page = renderPage(r, a);
	assert.equal(page.headline, "Skill audit: 2 proposed updates, 1 archive?");
	assert.doesNotMatch(page.html, /\bchecked\b/);
	assert.equal((page.html.match(/type="checkbox"/g) ?? []).length, 3);
	assert.match(page.html, /data-anchor="user:1733650000000"/);
	assert.match(page.html, /&lt;b&gt;deleting&lt;\/b&gt;/);
	assert.match(page.html, /sensitive: merge\/approve\/push/);
	assert.match(page.html, /name="notes"/);
});

await check("apply: only ticked ids are written; a stale replace is skipped; re-apply is refused", () => {
	const r = setup();
	const agentsMd = path.join(r.agentDir, "AGENTS.md");
	const explorer = path.join(r.agentDir, "agents", "explorer.md");
	const skill = path.join(r.claudeDir, "skills", "deploy", "SKILL.md");
	audit(r, [
		{ target: agentsMd, op: "replace", old: "- Builds run hidden.", new: "- Builds run hidden; then `dotnet build-server shutdown`.", why: "w" },
		{ target: explorer, op: "append", new: "Never edit files.", why: "w" },
		{ target: skill, op: "replace", old: "Step one.", new: "Step one, from C:\\App-Deploy.", why: "w" },
	]);
	const explorerBefore = read(explorer);
	fs.writeFileSync(skill, read(skill).replace("Step one.", "Step 1."));
	const res = applyAudit(r, "20261208-120000", ["P1", "P3"]);
	assert.ok(!("error" in res));
	assert.deepEqual(res.applied.map((a) => a.id), ["P1"]);
	assert.deepEqual(res.skipped, [{ id: "P3", reason: "old text no longer matches" }]);
	assert.equal(read(agentsMd), "# Rules\r\n\r\n- Builds run hidden; then `dotnet build-server shutdown`.\r\n- Old share is \\\\192.0.2.1\\old.\r\n");
	assert.equal(read(explorer), explorerBefore);
	assert.equal(read(skill).includes("Step 1."), true);
	const again = applyAudit(r, "20261208-120000", ["p1", "P9"]);
	assert.ok(!("error" in again));
	assert.deepEqual(again.skipped.map((s) => s.reason), ["already applied", "no such item in this audit"]);
	assert.equal(listJournal(r).length, 1);
});

await check("apply: a target swapped for a junction after the audit is refused", () => {
	const r = setup();
	const skillDir = path.join(r.claudeDir, "skills", "deploy");
	audit(r, [{ target: path.join(skillDir, "SKILL.md"), op: "append", new: "- more", why: "w" }]);
	const outside = path.join(tmp, `outside${n}`);
	fs.mkdirSync(outside, { recursive: true });
	fs.writeFileSync(path.join(outside, "SKILL.md"), "outside\n");
	fs.rmSync(skillDir, { recursive: true });
	if (process.platform === "win32") execFileSync("cmd", ["/c", "mklink", "/J", skillDir, outside], { stdio: "ignore" });
	else fs.symlinkSync(outside, skillDir, "dir");
	const res = applyAudit(r, "20261208-120000", ["P1"]);
	assert.ok(!("error" in res));
	assert.equal(res.applied.length, 0);
	assert.equal(read(path.join(outside, "SKILL.md")), "outside\n");
});

await check("undo: entry restores the exact bytes; a file edited since is left alone; audit id undoes the rest", () => {
	const r = setup();
	const agentsMd = path.join(r.agentDir, "AGENTS.md");
	const explorer = path.join(r.agentDir, "agents", "explorer.md");
	const original = read(agentsMd);
	const explorerOriginal = read(explorer);
	audit(r, [
		{ target: agentsMd, op: "append", new: "- New rule.", why: "w" },
		{ target: explorer, op: "replace", old: "Read only.", new: "Read only. Never write.", why: "w" },
	]);
	const res = applyAudit(r, "20261208-120000", ["P1", "P2"]);
	assert.ok(!("error" in res) && res.applied.length === 2);
	assert.ok(read(agentsMd).endsWith("- New rule.\r\n"));
	const one = undo(r, "20261208-120000-P1");
	assert.ok(!("error" in one));
	assert.equal(one.undone.length, 1);
	assert.equal(read(agentsMd), original);
	fs.appendFileSync(explorer, "hand edit\n");
	const rest = undo(r, "20261208-120000");
	assert.ok(!("error" in rest));
	assert.equal(rest.undone.length, 0);
	assert.match(rest.skipped[0].reason, /changed since the apply/);
	assert.ok(read(explorer).includes("Never write."));
	fs.writeFileSync(explorer, read(explorer).replace("hand edit\n", ""));
	const last = undo(r, "20261208-120000");
	assert.ok(!("error" in last) && last.undone.length === 1);
	assert.equal(read(explorer), explorerOriginal);
	// Undone entries can be applied again.
	const re = applyAudit(r, "20261208-120000", ["P1"]);
	assert.ok(!("error" in re) && re.applied.length === 1);
});

await check("create and undo: a new skill folder appears and goes away again", () => {
	const r = setup();
	const file = path.join(r.claudeDir, "skills", "lab-booking", "SKILL.md");
	audit(r, [{ target: file, op: "create", new: "---\nname: lab-booking\n---\nAsk first.\n", why: "w" }]);
	const res = applyAudit(r, "20261208-120000", ["P1"]);
	assert.ok(!("error" in res) && res.applied.length === 1);
	assert.equal(read(file), "---\nname: lab-booking\n---\nAsk first.\n");
	const u = undo(r, "20261208-120000-P1");
	assert.ok(!("error" in u) && u.undone.length === 1);
	assert.equal(fs.existsSync(path.dirname(file)), false);
});

await check("archive and undo: the skill folder moves under skill-audit/archive and back", () => {
	const r = setup();
	const skill = path.join(r.claudeDir, "skills", "deploy", "SKILL.md");
	const a = audit(r, []);
	a.archive = [{ id: "A1", target: skill, kind: "skill", lastUsed: null, sensitive: [] }];
	writeAuditFile(r, a);
	const res = applyAudit(r, a.auditId, ["A1"]);
	assert.ok(!("error" in res) && res.applied.length === 1);
	assert.equal(fs.existsSync(skill), false);
	assert.ok(fs.existsSync(path.join(r.agentDir, "skill-audit", "archive", a.auditId, "skills", "deploy", "SKILL.md")));
	const u = undo(r, a.auditId);
	assert.ok(!("error" in u) && u.undone.length === 1);
	assert.equal(read(skill), "---\nname: deploy\n---\nStep one.\n");
});

await check("rejections: what the user left unticked is recorded from their answer, idempotently; a repeat is marked on the next audit", () => {
	const r = setup();
	const agentsMd = path.join(r.agentDir, "AGENTS.md");
	const a = audit(r, [
		{ target: agentsMd, op: "append", new: "- Rule one.", why: "w" },
		{ target: agentsMd, op: "append", new: "- Rule   two.", why: "w" },
		{ target: agentsMd, op: "append", new: "- Rule three.", why: "w" },
	]);
	// One tick comes back as a string, several as an array, none as no key.
	assert.deepEqual(tickedFromAnswer('{"apply":"p1","notes":""}'), ["P1"]);
	assert.deepEqual(tickedFromAnswer('{"apply":["P1","P3"]}'), ["P1", "P3"]);
	assert.deepEqual(tickedFromAnswer('{"notes":"none"}'), []);
	assert.equal(tickedFromAnswer("not json"), null);
	recordRejections(r, a, tickedFromAnswer('{"apply":"P1"}')!);
	recordRejections(r, a, ["P1"]);
	assert.deepEqual((readState(r).rejections ?? []).map((x) => x.id).sort(), ["P2", "P3"]);
	// Next audit: the same change with different spacing and case is recognised; a new one is not.
	const next = checkProposals(r, [
		{ target: agentsMd, op: "append", new: "- rule two.", why: "again" },
		{ target: agentsMd, op: "append", new: "- Rule four.", why: "w" },
	]).proposals;
	markRejected(next, readState(r));
	assert.ok(next[0].rejectedBefore);
	assert.equal(next[1].rejectedBefore, undefined);
	assert.match(renderPage(r, { auditId: "20261209-120000", createdAt: "", since: "2026-12-08T00:00:00Z", until: "2026-12-09T00:00:00Z", proposals: next, archive: [], rejected: [] }).html, /left this same change unticked/);
	// Older than 60 days drops out of what the auditor is told.
	assert.equal(recentRejections(readState(r), new Date(Date.now() + 61 * 86400000)).length, 0);
});

await check("curator: 30 days unused is stale, 90 is an archive item; needs coverage; recent use, recent files and locks are left out", async () => {
	const r = setup();
	const days = (d: number) => new Date(Date.now() - d * 86400000);
	const deploy = path.join(r.claudeDir, "skills", "deploy", "SKILL.md");
	const explorer = path.join(r.agentDir, "agents", "explorer.md");
	const monkey = path.join(r.claudeDir, "agents", "code-monkey.md");
	fs.mkdirSync(path.join(r.claudeDir, "skills", "lab"), { recursive: true });
	const lab = path.join(r.claudeDir, "skills", "lab", "SKILL.md");
	fs.writeFileSync(lab, "lab\n");
	for (const f of [deploy, explorer, monkey, lab]) fs.utimesSync(f, days(120), days(120));
	const transcript = path.join(tmp, `t${n}.jsonl`);
	const line = (o: unknown) => JSON.stringify(o) + "\n";
	fs.writeFileSync(
		transcript,
		line({ type: "message", timestamp: days(100).toISOString(), message: { role: "user", content: "hi" } }) +
			// A system prompt lists every skill; it is not use (live check, 2026-12-08).
			`{"type": "message", "timestamp": "${days(2).toISOString()}", "message": {"role": "system", "content": "skills/deploy/SKILL.md agents/explorer.md"}}\n` +
			line({ type: "message", timestamp: days(2).toISOString(), message: { role: "assistant", content: [{ type: "toolCall", name: "subagent", arguments: { agent: "code-monkey", task: "x" } }] } }) +
			line({ type: "message", timestamp: days(45).toISOString(), message: { role: "assistant", content: [{ type: "toolCall", name: "read", arguments: { path: "C:\\x\\skills\\lab\\SKILL.md" } }] } }),
	);
	const scan = await scanUsage({ files: [transcript], from: days(130).toISOString(), to: new Date().toISOString(), skills: ["deploy", "lab"], agents: ["explorer", "code-monkey"], lastUsed: {} });
	assert.ok(scan.lastUsed["agent:code-monkey"]);
	assert.ok(scan.lastUsed["skill:lab"]);
	assert.equal(scan.lastUsed["skill:deploy"], undefined);
	const none = curate(r, { lastUsed: scan.lastUsed });
	assert.equal(none.archive.length + none.stale.length, 0);
	const c = curate(r, { coverageFrom: scan.earliest!, lastUsed: scan.lastUsed });
	const name = (t: string) => path.basename(t.endsWith("SKILL.md") ? path.dirname(t) : t);
	assert.deepEqual(c.archive.map((i) => name(i.target)).sort(), ["deploy", "explorer.md"]);
	assert.deepEqual(c.stale.map((i) => name(i.target)), ["lab"]);
	assert.deepEqual(curate(r, { coverageFrom: scan.earliest!, lastUsed: scan.lastUsed }, ["DEPLOY", "lab"]).archive.map((i) => name(i.target)), ["explorer.md"]);
});

await check("skill_propose checks: read-before-propose, locks, support files only under an existing skill, evidence anchors", () => {
	const r = setup();
	const skill = path.join(r.claudeDir, "skills", "deploy", "SKILL.md");
	const readSet = new Set<string>();
	const ctx = { existing: [] as any[], readSet, locked: ["AGENTS.md"] };
	const refused = checkProposal(r, { target: skill, op: "replace", old: "Step one.", new: "Step 1.", why: "w" }, ctx);
	assert.match((refused as { error: string }).error, /read-before-propose/);
	readSet.add(normPath(skill));
	assert.ok("proposal" in checkProposal(r, { target: skill, op: "replace", old: "Step one.", new: "Step 1.", why: "w" }, ctx));
	assert.match((checkProposal(r, { target: path.join(r.agentDir, "AGENTS.md"), op: "append", new: "- x", why: "w" }, ctx) as { error: string }).error, /locked/);
	assert.ok("proposal" in checkProposal(r, { target: path.join(r.claudeDir, "skills", "deploy", "references", "share.md"), op: "create", new: "# Share\n", why: "w" }, ctx));
	assert.ok("error" in checkProposal(r, { target: path.join(r.claudeDir, "skills", "deploy", "notes.md"), op: "create", new: "x", why: "w" }, ctx));
	assert.ok("error" in checkProposal(r, { target: path.join(r.claudeDir, "skills", "nope", "references", "a.md"), op: "create", new: "x", why: "w" }, ctx));
	const msgs = [
		{ role: "user", content: [{ type: "text", text: "The deploy folder is  C:\\App-Deploy now." }], timestamp: 111 },
		{ role: "assistant", content: [{ type: "text", text: "ok" }], timestamp: 222 },
	];
	assert.equal(findAnchor(msgs, "deploy folder is C:\\App-Deploy"), "user:111");
	assert.equal(findAnchor(msgs, "never said this at all"), null);
});

function reply(content: any[], usage = { input: 10, output: 5, cacheRead: 1000, cacheWrite: 0 }): any {
	return { role: "assistant", content, api: "x", provider: "x", model: "x", usage: { ...usage, totalTokens: 0, cost: {} }, stopReason: content.some((c) => c.type === "toolCall") ? "toolUse" : "stop", timestamp: Date.now() };
}

await check("review loop: whitelisted tools run, others are denied by name, the base is replayed first, the reply ends it", async () => {
	const seen: any[][] = [];
	const script = [
		reply([{ type: "toolCall", id: "1", name: "bash", arguments: { command: "rm -rf /" } }, { type: "toolCall", id: "2", name: "read", arguments: { path: "x" } }]),
		reply([{ type: "toolCall", id: "3", name: "skill_propose", arguments: { target: "t" } }]),
		reply([{ type: "text", text: "P1 proposed." }]),
	];
	const calls: string[] = [];
	const tools: Record<string, ToolExecutor> = {
		read: async () => (calls.push("read"), { text: "file text" }),
		skill_propose: async () => (calls.push("propose"), { text: "recorded P1" }),
	};
	const base: any[] = [{ role: "system", content: "sys", toolsAdded: [], timestamp: 1 }, { role: "user", content: "hi", timestamp: 2 }];
	const res = await runReview({ base, prompt: "review", complete: async (m) => (seen.push(m.slice()), script.shift()!), tools, signal: new AbortController().signal, inputBudget: null });
	assert.equal(res.status, "done");
	assert.equal(res.iterations, 3);
	assert.deepEqual(calls, ["read", "propose"]);
	assert.deepEqual(res.denied, ["bash"]);
	assert.equal(seen[0][0], base[0]);
	assert.equal(seen[0].length, 3);
	const denial = seen[1].find((m: any) => m.role === "toolResult" && m.toolCallId === "1");
	assert.ok(denial.isError);
	assert.match(denial.content[0].text, /denied non-whitelisted tool: bash\. Allowed here: read to read, skill_propose to propose/);
	assert.equal(res.finalText, "P1 proposed.");
	assert.equal(res.firstRequest!.cacheRead, 1000);
});

await check("review loop: iteration cap, input budget and cancel stop it", async () => {
	const loop = () => reply([{ type: "toolCall", id: String(Math.random()), name: "read", arguments: {} }], { input: 100, output: 1, cacheRead: 400, cacheWrite: 0 });
	const tools: Record<string, ToolExecutor> = { read: async () => ({ text: "x" }) };
	const capped = await runReview({ base: [], prompt: "p", complete: async () => loop(), tools, signal: new AbortController().signal, inputBudget: null, maxIterations: 16 });
	assert.equal(capped.status, "iterations");
	assert.equal(capped.iterations, 16);
	const budget = await runReview({ base: [], prompt: "p", complete: async () => loop(), tools, signal: new AbortController().signal, inputBudget: 300 });
	assert.equal(budget.status, "budget");
	assert.equal(budget.iterations, 3); // 100 new input each; the 400 cached per request does not count
	const ac = new AbortController();
	const cancelled = await runReview({ base: [], prompt: "p", complete: async () => (ac.abort(), loop()), tools, signal: ac.signal, inputBudget: null });
	assert.equal(cancelled.status, "cancelled");
	assert.equal(inputBudget(200_000), 150_000);
	assert.equal(inputBudget(1_000_000), 600_000);
	assert.equal(inputBudget(undefined), 120_000);
	assert.equal(inputBudget(200_000, 0), null);
});

await check("review prompt: keeps Hermes's preference order and do-not-capture rules, lists rejections and locks, no 'most sessions' push", () => {
	const p = buildReviewPrompt({ agentsMd: "A", skillsRoot: "S", agentDirs: ["D"], coveredUpTo: { anchor: "user:1796600000000", at: "2026-12-01T00:00:00Z", opening: "Build it" }, rejections: [{ date: "2026-12-02T00:00:00Z", target: "T", summary: "old idea" }], locked: ["deploy"], maxProposals: 12, existing: ["S/deploy/SKILL.md"] });
	for (const s of ["UPDATE A SKILL THAT WAS IN PLAY", "UPDATE AN EXISTING UMBRELLA", "ADD A SUPPORT FILE", "CREATE A NEW CLASS-LEVEL SKILL", "Read-before-propose (ENFORCED", "Negative claims about tools", "Unresolved failures", "FIRST-CLASS", "(The user, YYYY-MM-DD)", "unless there is new evidence after the rejection date", "old idea", "Locked", "Build it", "Only propose from what happened after message user:1796600000000", "earlier turns are context only", "S/deploy/SKILL.md", "One lesson per proposal"]) {
		assert.ok(p.includes(s), s);
	}
	assert.ok(!/most sessions produce/i.test(p));
});

fs.rmSync(tmp, { recursive: true, force: true });
console.log(failures === 0 ? "\nall passed" : `\n${failures} failed`);
process.exit(failures === 0 ? 0 : 1);
