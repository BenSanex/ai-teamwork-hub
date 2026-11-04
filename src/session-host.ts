import * as fs from "node:fs";
import {
	type AgentSession,
	type AgentSessionRuntime,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	type CreateAgentSessionRuntimeFactory,
	resolveModelScopeWithDiagnostics,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { isExcluded } from "./excludes.ts";
import { AGENT_DIR } from "./paths.ts";
import { createHostUIContext, type UiEvent, type UiRequest } from "./ui-context.ts";

export interface SessionHost {
	runtime: AgentSessionRuntime;
	readonly session: AgentSession;
	extensionNames(): string[];
	/** Called after /new or /resume swaps the AgentSession, once extensions are rebound. */
	onSessionChanged(listener: (session: AgentSession) => void): () => void;
	resolveUiResponse: (resp: { id: string; value?: string; confirmed?: boolean; cancelled?: boolean }) => boolean;
	uiContext: any;
}

// Same shape as pi's own main.js factory, minus CLI flags and project-trust prompts.
const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
	const services = await createAgentSessionServices({
		cwd,
		agentDir,
		resourceLoaderOptions: {
			extensionsOverride: (base) => ({
				...base,
				extensions: base.extensions.filter((e) => !isExcluded(e.path)),
			}),
		},
	});
	// enabledModels scopes the model picker, as it scopes model cycling in the terminal.
	const patterns = services.settingsManager.getEnabledModels();
	const scope =
		patterns && patterns.length > 0
			? await resolveModelScopeWithDiagnostics(patterns, services.modelRuntime, { signal: AbortSignal.timeout(15_000) })
			: undefined;
	const created = await createAgentSessionFromServices({
		services,
		sessionManager,
		sessionStartEvent,
		scopedModels: scope?.scopedModels,
	});
	const loaderErrors = services.resourceLoader.getExtensions().errors.map(({ path, error }) => ({
		type: "error" as const,
		message: `Failed to load extension "${path}": ${error}`,
	}));
	const scopeDiagnostics = (scope?.diagnostics ?? []).map((d) => ({ type: "warning" as const, message: d.message }));
	return { ...created, services, diagnostics: [...services.diagnostics, ...loaderErrors, ...scopeDiagnostics] };
};

export async function createSessionHost(opts: {
	cwd: string;
	/** Session file to reopen (the supervisor's restart passes the one that was live); falls back to the most recent. */
	resumeSessionFile?: string;
	emitUiRequest: (req: UiRequest) => void;
	emitUiEvent: (evt: UiEvent) => void;
}): Promise<SessionHost> {
	const runtime = await createAgentSessionRuntime(createRuntime, {
		cwd: opts.cwd,
		agentDir: AGENT_DIR,
		sessionManager:
			opts.resumeSessionFile && fs.existsSync(opts.resumeSessionFile)
				? SessionManager.open(opts.resumeSessionFile)
				: SessionManager.continueRecent(opts.cwd),
	});
	for (const d of runtime.diagnostics) console.log(`workhub: [${d.type}] ${d.message}`);

	const { ctx: uiContext, resolveResponse } = createHostUIContext({
		emitRequest: opts.emitUiRequest,
		emitEvent: opts.emitUiEvent,
	});
	const listeners = new Set<(session: AgentSession) => void>();

	async function bind(session: AgentSession): Promise<void> {
		await session.bindExtensions({
			uiContext,
			mode: "rpc",
			commandContextActions: {
				waitForIdle: () => session.waitForIdle(),
				newSession: (options) => runtime.newSession(options),
				fork: async (entryId, forkOptions) => ({ cancelled: (await runtime.fork(entryId, forkOptions)).cancelled }),
				navigateTree: async (targetId, options) => ({
					cancelled: (await session.navigateTree(targetId, options)).cancelled,
				}),
				switchSession: (sessionPath, options) => runtime.switchSession(sessionPath, options),
				reload: () => session.reload(),
			},
			onError: (err) => opts.emitUiEvent({ type: "extension_ui_request", method: "notify", notifyType: "error", message: `${err.extensionPath}: ${err.error}` }),
		});
	}

	runtime.setRebindSession(async (session) => {
		await bind(session);
		for (const l of listeners) l(session);
	});
	await bind(runtime.session);

	return {
		runtime,
		get session() {
			return runtime.session;
		},
		extensionNames: () => runtime.services.resourceLoader.getExtensions().extensions.map((e) => e.path),
		onSessionChanged(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		resolveUiResponse: resolveResponse,
		uiContext,
	};
}
