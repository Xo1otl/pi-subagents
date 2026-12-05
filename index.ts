import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerSpawnTool } from "./agent/depth.ts";
import { createSubagentIntegration } from "./agent/index.ts";
import { sessionOwner } from "./agent/sessions.ts";
import { createSubagentUI } from "./ui/index.ts";

export default function subagentsExtension(pi: ExtensionAPI): void {
	const ui = sessionOwner(pi.events) ? undefined : createSubagentUI(pi);
	const tool = createSubagentIntegration(pi, ui);
	registerSpawnTool(pi, ui ? { ...tool, ...ui.toolRenderers } : tool);
}
