import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerSubagents } from "./agent/index.ts";
import { createSubagentUI } from "./ui/index.ts";

export default function subagentsExtension(pi: ExtensionAPI): void {
	registerSubagents(pi, createSubagentUI);
}
