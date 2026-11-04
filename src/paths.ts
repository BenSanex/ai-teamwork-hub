import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export const AGENT_DIR = getAgentDir();
// Token/port handoff the canvas extension reads to wire its chat drawer to this host.
export const HOST_DIR = join(AGENT_DIR, "canvas-host");
