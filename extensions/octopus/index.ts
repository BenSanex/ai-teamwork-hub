/**
 * Octopus: one brain, many arms. Small node agents on other machines (node/, Go) dial out to
 * this hub and run the commands node_exec sends them, under their own local policy.
 *
 * Root session only (depth 0). The listener starts on the first pair, list or exec call, or at
 * session start when a paired node exists, so an unused install opens no port. It binds
 * 127.0.0.1:7795 unless <agentDir>/octopus/config.json (or WORKHUB_OCTOPUS_HOST/_PORT/
 * _ALLOW_REMOTE) says otherwise; a non-loopback address needs allowRemote, wildcards are refused.
 * The transport is plain HTTP: use non-loopback only on a host-only or otherwise trusted network.
 */
import * as path from "node:path";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { DEFAULT_TIMEOUT_S, Hub, MAX_TIMEOUT_S, formatResult, loadConfig } from "./hub.ts";

function getCurrentDepth(): number {
	const parsed = Number.parseInt(process.env.PI_SUBAGENT_DEPTH ?? "0", 10);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function ok(text: string, details: unknown = {}) {
	return { content: [{ type: "text" as const, text }], details };
}

function err(text: string, details: unknown = {}) {
	return { content: [{ type: "text" as const, text }], details, isError: true };
}

export default function (pi: ExtensionAPI) {
	if (getCurrentDepth() > 0) return;

	const stateDir = process.env.WORKHUB_OCTOPUS_DIR || path.join(getAgentDir(), "octopus");
	const hub = new Hub({ stateDir });
	let starting: Promise<{ host: string; port: number }> | undefined;

	function ensureListening(): Promise<{ host: string; port: number }> {
		if (hub.address) return Promise.resolve(hub.address);
		if (!starting) {
			starting = hub.listen(loadConfig(stateDir)).finally(() => {
				starting = undefined;
			});
		}
		return starting;
	}

	async function listening(): Promise<{ url: string } | { error: string }> {
		try {
			const a = await ensureListening();
			return { url: `http://${a.host.includes(":") ? `[${a.host}]` : a.host}:${a.port}` };
		} catch (e) {
			return { error: `octopus listener could not start: ${(e as Error).message}` };
		}
	}

	pi.registerTool({
		name: "octopus_pair",
		label: "Octopus pair",
		description: [
			"Create a one-time pairing code (valid 10 minutes, single use) for a new octopus node, and start the node listener if needed.",
			"Returns the exact octopus-node command to run on the other machine. Give the code to the user; never paste it into files or tickets.",
		].join(" "),
		parameters: Type.Object({
			name: Type.Optional(Type.String({ description: "Name the node will register as (letters, digits, . _ -). Used in the suggested command." })),
		}),
		execute: async (_toolCallId, params) => {
			const l = await listening();
			if ("error" in l) return err(l.error);
			const { code, expiresAt } = hub.createPairCode();
			const name = params.name?.trim() || "<name>";
			return ok(
				[
					`Pairing code: ${code} (single use, expires ${expiresAt})`,
					`Hub: ${l.url}`,
					`On the node: octopus-node pair --hub ${l.url} --code ${code} --name ${name}`,
					"then: octopus-node run",
					"A new node runs nothing until its policy allows it (octopus-node policy --mode full|allowlist).",
				].join("\n"),
				{ expiresAt, hub: l.url },
			);
		},
	});

	pi.registerTool({
		name: "octopus_revoke",
		label: "Octopus revoke",
		description: "Revoke a paired octopus node by name or id. Its secret stops working at once; pending jobs fail. The node must be paired again to come back.",
		parameters: Type.Object({ node: Type.String({ description: "Node name or id." }) }),
		execute: async (_toolCallId, params) => {
			const node = hub.revoke(params.node);
			return node ? ok(`revoked ${node.name} (${node.id})`) : err(`no paired node "${params.node}"`);
		},
	});

	pi.registerTool({
		name: "node_list",
		label: "Node list",
		description: "List paired octopus nodes: name, OS, hostname, online, last seen, and the policy mode the node reports (full, allowlist).",
		parameters: Type.Object({
			include_revoked: Type.Optional(Type.Boolean({ description: "Also show revoked nodes." })),
		}),
		execute: async (_toolCallId, params) => {
			const l = await listening();
			const nodes = hub.list(params.include_revoked === true);
			const head = "error" in l ? l.error : `listening on ${l.url}`;
			if (nodes.length === 0) return ok(`${head}\nNo paired nodes. Use octopus_pair.`, { nodes });
			const lines = nodes.map(
				(n) =>
					`${n.name}  ${n.revoked ? "REVOKED" : n.online ? "online" : "offline"}  os=${n.os || "?"}  host=${n.hostname || "?"}  mode=${n.mode}  last seen=${n.lastSeen ?? "not since hub start"}`,
			);
			return ok(`${head}\n${lines.join("\n")}`, { nodes });
		},
	});

	pi.registerTool({
		name: "node_exec",
		label: "Node exec",
		description: [
			"Run a shell command on an octopus node (PowerShell on Windows, sh elsewhere) and return stdout, stderr, exit code and duration.",
			`Timeout defaults to ${DEFAULT_TIMEOUT_S}s, max ${MAX_TIMEOUT_S}s; on timeout the node kills the whole process tree.`,
			"Output is capped at 64 KB per stream. The node may refuse the command under its own policy.",
			"Commands are logged verbatim on the hub and the node: never put a password or token in one.",
			"On Windows, do not set $ErrorActionPreference='Stop' around native tools that write to stderr (git, npm, dotnet): each stderr line becomes an error.",
		].join(" "),
		parameters: Type.Object({
			node: Type.String({ description: "Node name or id (see node_list)." }),
			command: Type.String({ description: "Command line to run." }),
			cwd: Type.Optional(Type.String({ description: "Working directory on the node." })),
			timeout_s: Type.Optional(Type.Number({ description: `Seconds before the process tree is killed (1-${MAX_TIMEOUT_S}, default ${DEFAULT_TIMEOUT_S}).` })),
		}),
		execute: async (_toolCallId, params, signal) => {
			const l = await listening();
			if ("error" in l) return err(l.error);
			const r = await hub.exec(params.node, { command: params.command, cwd: params.cwd, timeoutS: params.timeout_s }, signal);
			const text = formatResult(r);
			return r.refused || r.error || r.timedOut ? err(text, r) : ok(text, r);
		},
	});

	pi.on("session_start", async () => {
		if (hub.hasActiveNodes()) await listening();
	});

	pi.on("session_shutdown", async () => {
		await hub.close();
	});
}
