import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerRepoTools } from "./tools.ts";
import { registerCacheCommand } from "./cache-command.ts";

export default function piReposExtension(pi: ExtensionAPI) {
	registerRepoTools(pi);
	registerCacheCommand(pi);
}
