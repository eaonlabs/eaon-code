import { claudeAgentSdkApi } from "../api/claude-agent-sdk.lazy.ts";
import { envApiKeyAuth } from "../auth/helpers.ts";
import { ANTHROPIC_API_KEY_ENV } from "../env-api-keys.ts";
import { createProvider, type Provider } from "../models.ts";
import type { Model } from "../types.ts";
import { ANTHROPIC_MODELS } from "./anthropic.models.ts";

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

export function claudeAgentProvider(): Provider<"claude-agent-sdk"> {
	return createProvider({
		id: "claude-agent",
		name: "Claude Agent",
		baseUrl: "https://api.anthropic.com",
		auth: { apiKey: envApiKeyAuth("Anthropic API key", [ANTHROPIC_API_KEY_ENV]) },
		models: claudeAgentModels(),
		api: claudeAgentSdkApi(),
	});
}
