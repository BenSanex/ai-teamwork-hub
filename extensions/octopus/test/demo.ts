// Loads the real extension with a stand-in pi and drives its tools, as the agent would.
//
// Local (hub and node on this machine, throwaway state, node binary from dist/):
//   node test/demo.ts local
// Remote (hub only; the node is paired and run by hand on the other machine):
//   WORKHUB_OCTOPUS_HOST=192.0.2.1 WORKHUB_OCTOPUS_ALLOW_REMOTE=1 node test/demo.ts remote <name> <wait_s> "<cmd>"...
// remote writes the pairing command to <state dir>/pair-command.txt (read it, then delete it),
// waits up to wait_s for the node, runs each command, revokes the node and exits.
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "octopus-demo-"));
process.env.WORKHUB_OCTOPUS_DIR = stateDir;
delete process.env.PI_SUBAGENT_DEPTH;

type Tool = { name: string; execute: (id: string, params: any, signal?: AbortSignal) => Promise<any> };
const tools = new Map<string, Tool>();
const handlers = new Map<string, (() => Promise<void>)[]>();
const fakePi = {
	registerTool: (t: Tool) => tools.set(t.name, t),
	on: (ev: string, fn: () => Promise<void>) => handlers.set(ev, [...(handlers.get(ev) ?? []), fn]),
};
const ext = (await import("../index.ts")).default;
ext(fakePi as any);

async function call(name: string, params: Record<string, unknown>): Promise<string> {
	const r = await tools.get(name)!.execute("demo", params);
	const text = r.content.map((c: any) => c.text).join("\n");
	const shown = text.length > 800 ? `${text.slice(0, 800)}... [${text.length} chars]` : text;
	console.log(`\n> ${name} ${JSON.stringify(params)}${r.isError ? "  [isError]" : ""}\n${shown}`);
	return text;
}

async function waitOnline(name: string, waitS: number): Promise<boolean> {
	const end = Date.now() + waitS * 1000;
	while (Date.now() < end) {
		const r = await tools.get("node_list")!.execute("demo", {});
		if (r.details.nodes.some((n: any) => n.name === name && n.online)) return true;
		await new Promise((res) => setTimeout(res, 1000));
	}
	return false;
}

const mode = process.argv[2];
let exitCode = 0;
const killTimer = setTimeout(() => {
	console.log("demo: hard timeout");
	process.exit(9);
}, 15 * 60_000);

try {
	if (mode === "local") {
		const bin = path.resolve(here, "..", "..", "..", "dist", process.platform === "win32" ? "octopus-node-windows-amd64.exe" : "octopus-node-linux-amd64");
		const nodeDir = path.join(stateDir, "node");
		const pairText = await call("octopus_pair", { name: "local-demo" });
		const cmdLine = /On the node: octopus-node (.*)/.exec(pairText)![1].split(" ");
		// Async: the hub runs in this process, so a sync spawn would block it.
		const run = (args: string[]) =>
			new Promise<number | null>((resolve) => {
				const c = spawn(bin, [...args, "--config-dir", nodeDir], { stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 });
				let out = "";
				c.stdout.on("data", (d) => (out += d));
				c.stderr.on("data", (d) => (out += d));
				c.on("exit", (code) => {
					console.log(`$ octopus-node ${args[0]} ...\n${out.trim()}`);
					resolve(code);
				});
			});
		await run(cmdLine);
		const child = spawn(bin, ["run", "--config-dir", nodeDir], { stdio: ["ignore", "pipe", "pipe"] });
		child.stdout.on("data", (d) => process.stdout.write(`[node] ${d}`));
		child.stderr.on("data", (d) => process.stdout.write(`[node] ${d}`));
		const exited = new Promise<number | null>((res) => child.on("exit", (c) => res(c)));
		if (!(await waitOnline("local-demo", 20))) throw new Error("node never came online");
		await call("node_list", {});
		await call("node_exec", { node: "local-demo", command: "whoami" }); // default policy: refused
		await run(["policy", "--allow", "whoami", "--allow", "hostname"]);
		await call("node_exec", { node: "local-demo", command: "whoami" });
		await call("node_exec", { node: "local-demo", command: "hostname" });
		await call("node_exec", { node: "local-demo", command: "hostname; whoami" }); // metachar refused
		await run(["policy", "--mode", "full"]);
		await call("node_exec", { node: "local-demo", command: "Get-Item C:\\octopus-no-such-path" });
		await call("node_exec", { node: "local-demo", command: "Start-Sleep 30", timeout_s: 3 });
		await call("node_exec", { node: "local-demo", command: "Write-Output ('y' * 100000)" });
		await call("octopus_revoke", { node: "local-demo" });
		const code = await Promise.race([exited, new Promise((r) => setTimeout(() => r("still running"), 10_000))]);
		console.log(`\nnode exit after revoke: ${code}`);
		// 3 is exitRefused in node/main.go.
		if (code !== 3) {
			child.kill();
			exitCode = 1;
		}
		const log = fs.readFileSync(path.join(nodeDir, "octopus-node.log"), "utf8").trim().split("\n");
		console.log(`node log: ${log.length} lines; last: ${log[log.length - 1]}`);
		const nodes = fs.readFileSync(path.join(stateDir, "nodes.json"), "utf8");
		const creds = JSON.parse(fs.readFileSync(path.join(nodeDir, "credentials.json"), "utf8"));
		console.log(`hub nodes.json contains the node secret: ${nodes.includes(creds.secret)}`);
		if (process.platform === "win32") {
			const acl = spawnSync("icacls", [path.join(nodeDir, "credentials.json")], { encoding: "utf8" }).stdout;
			console.log(`credentials.json ACL:\n${acl.trim()}`);
		}
	} else if (mode === "remote") {
		const [name, waitS, ...cmds] = process.argv.slice(3);
		const pairText = await call("octopus_pair", { name });
		fs.writeFileSync(path.join(stateDir, "pair-command.txt"), /On the node: (.*)/.exec(pairText)![1]);
		console.log(`pair command in ${path.join(stateDir, "pair-command.txt")}`);
		if (!(await waitOnline(name, Number(waitS)))) throw new Error(`${name} never came online`);
		await call("node_list", {});
		for (const c of cmds) await call("node_exec", { node: name, command: c, timeout_s: 60 });
		await call("octopus_revoke", { node: name });
	} else {
		console.log("usage: node test/demo.ts local | remote <name> <wait_s> <cmd>...");
		exitCode = 2;
	}
} catch (e) {
	console.log(`demo failed: ${(e as Error).message}`);
	exitCode = 1;
} finally {
	for (const fn of handlers.get("session_shutdown") ?? []) await fn();
	clearTimeout(killTimer);
	fs.rmSync(stateDir, { recursive: true, force: true });
}
process.exit(exitCode);
