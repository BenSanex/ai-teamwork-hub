/**
 * `/exit` — alias for pi's built-in `/quit`.
 *
 * pi handles `/quit` natively in interactive mode. This adds `/exit` (and
 * `/q`) as aliases so muscle memory from other shells and REPLs works too.
 * Both call `ctx.shutdown()`, the same graceful shutdown path `/quit` uses.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	for (const name of ["exit", "q"]) {
		pi.registerCommand(name, {
			description: "Quit pi (alias for /quit)",
			handler: async (_args, ctx) => {
				ctx.shutdown();
			},
		});
	}
}
