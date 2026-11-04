import {
	CLAUDE_AGENT_AUTH_ENV,
	CLAUDE_AGENT_CLAUDE_CODE_LOGIN,
	claudeAgentSdkApi,
	getClaudeCodeAccount,
} from "../api/claude-agent-sdk.lazy.ts";
import type { ApiKeyAuth } from "../auth/types.ts";
import { ANTHROPIC_API_KEY_ENV } from "../env-api-keys.ts";
import { createProvider, type Provider } from "../models.ts";
import type { Model } from "../types.ts";
import { ANTHROPIC_MODELS } from "./anthropic.models.ts";

const AGENT_SDK_DOCS_URL = "https://code.claude.com/docs/en/agent-sdk/overview";

/**
 * Claude models through the Claude Agent SDK, from the Anthropic catalog. Only adaptive-thinking
 * models (Claude 4.6 and later) are listed: their thinking maps onto the SDK's effort setting.
 * Dated snapshot ids are left out; the aliases cover them.
 */
function claudeAgentModels(): Model<"claude-agent-sdk">[] {
	const models: Model<"claude-agent-sdk">[] = [];
	for (const model of Object.values(ANTHROPIC_MODELS)) {
		if (model.compat?.forceAdaptiveThinking !== true || /-\d{8}$/.test(model.id)) continue;
		const { compat: _compat, ...rest } = model;
		models.push({ ...rest, api: "claude-agent-sdk", provider: "claude-agent" });
	}
	return models;
}

/**
 * An Anthropic API key, or Claude Code's own login. The login choice stores no secret: Claude Code
 * keeps its credentials and authenticates its own requests, and Eaon only records the choice.
 */
const claudeAgentAuth: ApiKeyAuth = {
	name: "Anthropic API key or Claude Code login",
	login: async (interaction) => {
		interaction.signal.throwIfAborted();
		const method = await interaction.prompt({
			type: "select",
			message: "Select Claude Agent authentication method:",
			options: [
				{ id: "api-key", label: "Anthropic API key", description: "Billed per token to your Anthropic account" },
				{
					id: CLAUDE_AGENT_CLAUDE_CODE_LOGIN,
					label: "Claude Code login",
					description: "Uses your Claude Code sign-in and plan; not approved by Anthropic",
				},
			],
		});
		interaction.signal.throwIfAborted();
		if (method === "api-key") {
			const key = await interaction.prompt({ type: "secret", message: "Enter Anthropic API key" });
			interaction.signal.throwIfAborted();
			return { type: "api_key", key };
		}
		if (method !== CLAUDE_AGENT_CLAUDE_CODE_LOGIN) throw new Error(`Unknown Claude Agent auth method: ${method}`);

		interaction.notify({ type: "progress", message: "Checking Claude Code login..." });
		const account = await getClaudeCodeAccount(interaction.signal);
		interaction.signal.throwIfAborted();
		const signedIn =
			(account.tokenSource !== undefined && account.tokenSource !== "none") ||
			(account.apiKeySource !== undefined && account.apiKeySource !== "none");
		if (!signedIn) {
			throw new Error("Claude Code is not signed in. Run `claude`, sign in with /login, then try again.");
		}
		const who = [account.email, account.subscriptionType].filter(Boolean).join(", ");
		interaction.notify({
			type: "info",
			message:
				`Using Claude Code login${who ? ` (${who})` : ""}. ` +
				"Anthropic's Agent SDK terms do not allow third-party apps to offer Claude subscription login " +
				"without approval, so Anthropic may limit or restrict this use. An Anthropic API key is the supported method.",
			links: [{ label: "Claude Agent SDK terms", url: AGENT_SDK_DOCS_URL }],
		});
		return { type: "api_key", env: { [CLAUDE_AGENT_AUTH_ENV]: CLAUDE_AGENT_CLAUDE_CODE_LOGIN } };
	},
	resolve: async ({ ctx, credential, signal }) => {
		signal.throwIfAborted();
		if (credential?.key) {
			return { auth: { apiKey: credential.key }, env: credential.env, source: "stored credential" };
		}
		if (credential?.env?.[CLAUDE_AGENT_AUTH_ENV] === CLAUDE_AGENT_CLAUDE_CODE_LOGIN) {
			// Headers mark the provider as configured without an API key, as for other keyless providers.
			return {
				auth: { headers: {} },
				env: { [CLAUDE_AGENT_AUTH_ENV]: CLAUDE_AGENT_CLAUDE_CODE_LOGIN },
				source: "Claude Code login",
			};
		}
		const apiKey = await ctx.env(ANTHROPIC_API_KEY_ENV);
		signal.throwIfAborted();
		return apiKey ? { auth: { apiKey }, source: ANTHROPIC_API_KEY_ENV } : undefined;
	},
};

export function claudeAgentProvider(): Provider<"claude-agent-sdk"> {
	return createProvider({
		id: "claude-agent",
		name: "Claude Agent",
		baseUrl: "https://api.anthropic.com",
		auth: { apiKey: claudeAgentAuth },
		models: claudeAgentModels(),
		api: claudeAgentSdkApi(),
	});
}
