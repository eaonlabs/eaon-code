import type { ProviderStreams } from "../types.ts";
import { lazyApi } from "./lazy.ts";

/**
 * Loads the implementation through a variable specifier so bundlers (browser smoke, Bun compile)
 * cannot follow the import into the Node-only Claude Agent SDK. The `.ts`/`.js` rewrite keeps the
 * trick working from both source and built output.
 */
const importNodeOnlyApi = (specifier: string): Promise<unknown> => {
	const runtimeSpecifier = import.meta.url.endsWith(".js") ? specifier.replace(/\.ts$/, ".js") : specifier;
	return import(runtimeSpecifier);
};

export const claudeAgentSdkApi = (): ProviderStreams =>
	lazyApi(async () => (await importNodeOnlyApi("./claude-agent-sdk.ts")) as ProviderStreams);
