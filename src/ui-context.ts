// ExtensionUIContext backed by the browser: dialog methods (select/confirm/input/editor)
// emit a "ui_request" over SSE and return a promise resolved by POST /api/ui-response.
// Fire-and-forget methods (notify/setStatus/setWidget/setTitle) emit a "ui_event" over SSE.
// Mirrors the shapes in docs/rpc-extension-ui.md so the browser-side protocol matches an
// already-documented contract.
import * as crypto from "node:crypto";

export interface UiRequest {
	type: "extension_ui_request";
	id: string;
	method: "select" | "confirm" | "input" | "editor";
	title: string;
	options?: string[];
	message?: string;
	placeholder?: string;
	prefill?: string;
}

export interface UiResponse {
	id: string;
	value?: string;
	confirmed?: boolean;
	cancelled?: boolean;
}

export interface UiEvent {
	type: "extension_ui_request";
	method: "notify" | "setStatus" | "setWidget" | "setTitle";
	message?: string;
	notifyType?: "info" | "warning" | "error";
	statusKey?: string;
	statusText?: string;
	widgetKey?: string;
	widgetLines?: string[];
	widgetPlacement?: "aboveEditor" | "belowEditor";
	title?: string;
}

export function createHostUIContext(opts: {
	emitRequest: (req: UiRequest) => void;
	emitEvent: (evt: UiEvent) => void;
}) {
	const pending = new Map<string, { resolve: (v: unknown) => void }>();

	function dialog<T>(req: Omit<UiRequest, "id" | "type">, decode: (r: UiResponse) => T): Promise<T> {
		const id = crypto.randomUUID();
		return new Promise<T>((resolve) => {
			pending.set(id, {
				resolve: (v) => resolve(decode(v as UiResponse)),
			});
			opts.emitRequest({ type: "extension_ui_request", id, ...req });
		});
	}

	function resolveResponse(resp: UiResponse): boolean {
		const entry = pending.get(resp.id);
		if (!entry) return false;
		pending.delete(resp.id);
		entry.resolve(resp);
		return true;
	}

	const ctx: any = {
		select: (title: string, options: string[]) =>
			dialog({ method: "select", title, options }, (r) => (r.cancelled ? undefined : r.value)),
		confirm: (title: string, message: string) =>
			dialog({ method: "confirm", title, message }, (r) => (r.cancelled ? false : (r.confirmed ?? false))),
		input: (title: string, placeholder?: string) =>
			dialog({ method: "input", title, placeholder }, (r) => (r.cancelled ? undefined : r.value)),
		editor: (title: string, prefill?: string) =>
			dialog({ method: "editor", title, prefill }, (r) => (r.cancelled ? undefined : r.value)),
		notify: (message: string, type?: string) => opts.emitEvent({ type: "extension_ui_request", method: "notify", message, notifyType: type as any }),
		onTerminalInput: () => () => {},
		setStatus: (key: string, text?: string) =>
			opts.emitEvent({ type: "extension_ui_request", method: "setStatus", statusKey: key, statusText: text }),
		setWorkingMessage: () => {},
		setWorkingVisible: () => {},
		setWorkingIndicator: () => {},
		setHiddenThinkingLabel: () => {},
		setWidget: (key: string, content: unknown, options?: { placement?: "aboveEditor" | "belowEditor" }) => {
			// The agents panel replaces the TUI's subagent tree widget, which otherwise fires a
			// setWidget event every ~700ms for a view nothing here renders.
			if (key === "subagent-tree") return;
			if (content === undefined || Array.isArray(content)) {
				opts.emitEvent({
					type: "extension_ui_request",
					method: "setWidget",
					widgetKey: key,
					widgetLines: content as string[] | undefined,
					widgetPlacement: options?.placement,
				});
			}
			// Component-factory widgets are terminal-only; ignored here, same as RPC mode.
		},
		setFooter: () => {},
		setHeader: () => {},
		setTitle: (title: string) => opts.emitEvent({ type: "extension_ui_request", method: "setTitle", title }),
		custom: async () => undefined,
		pasteToEditor: () => {},
		setEditorText: () => {},
		getEditorText: () => "",
		addAutocompleteProvider: () => {},
		setEditorComponent: () => {},
		getEditorComponent: () => undefined,
		// Plain-text theme: fg/bg/bold/etc. return their text argument unstyled.
		theme: new Proxy({}, { get: () => (...args: unknown[]) => args[args.length - 1] }),
		getAllThemes: () => [],
		getTheme: () => undefined,
		setTheme: () => ({ success: false, error: "Theme switching not supported in this host" }),
		getToolsExpanded: () => false,
		setToolsExpanded: () => {},
	};

	return { ctx, resolveResponse };
}
