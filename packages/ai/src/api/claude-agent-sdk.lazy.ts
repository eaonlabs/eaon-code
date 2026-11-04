import type { ProviderStreams } from "../types.ts";
import { lazyApi } from "./lazy.ts";

/** Provider env value that selects Claude Code's own login instead of an Anthropic API key. */
export const CLAUDE_AGENT_AUTH_ENV = "EAON_CLAUDE_AGENT_AUTH";
export const CLAUDE_AGENT_CLAUDE_CODE_LOGIN = "claude-code";

/** The account Claude Code reports for its own login. */
export interface ClaudeCodeAccount {
	email?: string;
	organization?: string;
	subscriptionType?: string;
	tokenSource?: string;
	apiKeySource?: string;
	apiProvider?: string;
}

interface ClaudeAgentSdkModule extends ProviderStreams {
	getClaudeCodeAccount(signal: AbortSignal): Promise<ClaudeCodeAccount>;
}

/**
 * Loads the implementation through a variable specifier so bundlers (browser smoke, Bun compile)
 * cannot follow the import into the Node-only Claude Agent SDK. The `.ts`/`.js` rewrite keeps the
 * trick working from both source and built output.
 */
const importNodeOnlyApi = async (specifier: string): Promise<ClaudeAgentSdkModule> => {
	const runtimeSpecifier = import.meta.url.endsWith(".js") ? specifier.replace(/\.ts$/, ".js") : specifier;
	return (await import(runtimeSpecifier)) as ClaudeAgentSdkModule;
};

export const claudeAgentSdkApi = (): ProviderStreams => lazyApi(() => importNodeOnlyApi("./claude-agent-sdk.ts"));

/** Ask Claude Code which account its own login uses. Starts the SDK process without sending a model request. */
export async function getClaudeCodeAccount(signal: AbortSignal): Promise<ClaudeCodeAccount> {
	return (await importNodeOnlyApi("./claude-agent-sdk.ts")).getClaudeCodeAccount(signal);
}
