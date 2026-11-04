/**
 * Claude through the Claude Agent SDK.
 *
 * The Agent SDK runs its own agent loop in a child process. Eaon keeps its own loop, so this
 * module bridges the two: one long-lived SDK session per conversation, Eaon's tools exposed to
 * it through an in-process MCP server, and every SDK built-in tool disabled.
 *
 * One Eaon request is one model response. When the model calls tools, the SDK asks the MCP
 * server to run them; the server parks those calls until Eaon runs the tools itself and sends the
 * results with its next request. The session then continues with the next model response.
 *
 * A session is matched to a request by transcript fingerprints: the messages the session has
 * already seen must be a prefix of the request's messages. Anything the session cannot continue
 * (edited history, changed tools, a new process) starts a fresh session that receives the
 * earlier conversation as text.
 *
 * Authentication is an Anthropic API key, or Claude Code's own login when the user chose it. With
 * an API key the session runs in `--bare` mode, which never reads Claude.ai OAuth credentials or
 * the keychain. With Claude Code login, Eaon never reads those credentials: Claude Code signs its
 * own requests, and no API key from Eaon's environment reaches it.
 *
 * The SDK child process keeps Node's event loop alive only while a model response streams, so an
 * idle session never stops a finished `eaon -p` run from exiting.
 */
import { type ChildProcess, spawn } from "node:child_process";
import {
	type AccountInfo,
	type Options as AgentOptions,
	query as agentQuery,
	type Query,
	type SDKMessage,
	type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { BetaRawMessageStreamEvent } from "@anthropic-ai/sdk/resources/beta/messages/messages.js";
import type { ContentBlockParam } from "@anthropic-ai/sdk/resources/messages/messages.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema, type CallToolResult, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { calculateCost } from "../models.ts";
import type {
	AssistantMessage,
	ImageContent,
	Message,
	Model,
	SimpleStreamOptions,
	StopReason,
	StreamFunction,
	StreamOptions,
	TextContent,
	Tool,
	ToolCall,
	ToolResultMessage,
	TranscriptContext,
	UserMessage,
} from "../types.ts";
import { raceWithAbortSignal } from "../utils/abort.ts";
import { AssistantMessageEventStream } from "../utils/event-stream.ts";
import { shortHash } from "../utils/hash.ts";
import { ToolCallArgumentsStream } from "../utils/streaming-json.ts";
import { renderSystemMessageUpdate } from "../utils/text.ts";
import { getCurrentSystemPrompt, getCurrentTools } from "../utils/transcript.ts";
import { CLAUDE_AGENT_AUTH_ENV, CLAUDE_AGENT_CLAUDE_CODE_LOGIN } from "./claude-agent-sdk.lazy.ts";

export type ClaudeAgentEffort = "low" | "medium" | "high" | "xhigh" | "max";

export interface ClaudeAgentSdkOptions extends StreamOptions {
	/** Use adaptive thinking. Models that cannot turn thinking off ignore `false`. Default: false. */
	thinkingEnabled?: boolean;
	/** Effort for adaptive thinking. Default: the model's default effort. */
	effort?: ClaudeAgentEffort;
}

/** The part of an Agent SDK `Query` this module uses. Tests substitute a fake. */
export type ClaudeAgentQuery = AsyncIterable<SDKMessage> & Pick<Query, "setModel" | "applyFlagSettings" | "close">;

export type ClaudeAgentQueryFunction = (params: {
	prompt: AsyncIterable<SDKUserMessage>;
	options: AgentOptions;
}) => ClaudeAgentQuery;

export interface ClaudeAgentSdkStreams {
	stream: StreamFunction<"claude-agent-sdk", ClaudeAgentSdkOptions>;
	streamSimple: StreamFunction<"claude-agent-sdk", SimpleStreamOptions>;
	/** Close every live session. */
	closeAll(): void;
}

export interface ClaudeAgentSdkStreamsOptions {
	query?: ClaudeAgentQueryFunction;
	/** Live sessions kept at most. Default: 4. */
	maxSessions?: number;
	/** Idle time before a session is closed, in milliseconds. Default: 15 minutes. */
	idleTimeoutMs?: number;
}

const MCP_SERVER_NAME = "eaon";
const MCP_TOOL_PREFIX = `mcp__${MCP_SERVER_NAME}__`;
/** Claude Code caps MCP tool names, prefix included, at 64 characters. */
const MAX_MCP_TOOL_NAME_LENGTH = 64 - MCP_TOOL_PREFIX.length;
const TOOL_USE_ID_META_KEY = "claudecode/toolUseId";
const STDERR_TAIL_CHARS = 4000;

/** Retry statuses that will not succeed on retry. The SDK retries them anyway, so the turn fails at the first one. */
function isPermanentApiStatus(status: number | null): boolean {
	return status !== null && status >= 400 && status < 500 && status !== 408 && status !== 409 && status !== 429;
}

const DEFAULT_BASE_URL = "https://api.anthropic.com";
const ACCOUNT_CHECK_TIMEOUT_MS = 30_000;

// Environment variables that would move the session off the chosen auth or off the Anthropic API, or
// that a parent Claude Code session leaks into Eaon (the entrypoint would misreport the client).
const STRIPPED_ENV_VARS = [
	"ANTHROPIC_AUTH_TOKEN",
	"CLAUDE_CODE_OAUTH_TOKEN",
	"CLAUDE_CODE_USE_BEDROCK",
	"CLAUDE_CODE_USE_VERTEX",
	"CLAUDE_CODE_USE_FOUNDRY",
	"CLAUDECODE",
	"CLAUDE_CODE_ENTRYPOINT",
];

type BridgeState = "idle" | "streaming" | "awaiting-tools" | "closed";

interface PendingToolCall {
	id: string;
	mcpName: string;
	requested: boolean;
}

interface Turn {
	handle(message: SDKMessage): void;
	fail(error: unknown, reason?: "error" | "aborted"): void;
	readonly finished: boolean;
}

interface Bridge {
	key: string;
	query: ClaudeAgentQuery;
	input: InputQueue;
	toolNames: ToolNameMap;
	fingerprints: string[];
	state: BridgeState;
	model: string;
	effort: ClaudeAgentEffort | undefined;
	turn: Turn | undefined;
	toolCalls: Map<string, PendingToolCall>;
	results: Map<string, CallToolResult>;
	waiters: Map<string, (result: CallToolResult) => void>;
	/** Results the SDK still owes for turns that already finished on Eaon's side. */
	ignoredResults: number;
	lastUsed: number;
	idleTimer: ReturnType<typeof setTimeout> | undefined;
	stderr: string;
	child: ChildProcess | undefined;
	/** Claude Code reports no API key in use: requests bill its login's Claude plan, not per token. */
	planBilled: boolean;
}

/** Ref the SDK child and its pipes while a response streams; unref them otherwise. */
function holdProcess(bridge: Bridge): void {
	const child = bridge.child;
	if (!child) return;
	const active = bridge.state === "streaming";
	for (const handle of [child, child.stdin, child.stdout, child.stderr]) {
		const target = handle as { ref?: () => void; unref?: () => void } | null;
		if (active) target?.ref?.();
		else target?.unref?.();
	}
}

function setState(bridge: Bridge, state: BridgeState): void {
	bridge.state = state;
	holdProcess(bridge);
}

interface InputQueue {
	iterable: AsyncIterable<SDKUserMessage>;
	push(content: ContentBlockParam[]): void;
	close(): void;
}

/** The user chose Claude Code's own login, and no API key overrides it. */
function usesClaudeCodeLogin(options: StreamOptions | undefined): boolean {
	return !options?.apiKey && options?.env?.[CLAUDE_AGENT_AUTH_ENV] === CLAUDE_AGENT_CLAUDE_CODE_LOGIN;
}

/** Environment for the SDK child process. Without `apiKey`, Claude Code authenticates with its own login. */
function buildEnv(baseUrl: string, apiKey: string | undefined, providerEnv: StreamOptions["env"]) {
	const env: Record<string, string | undefined> = { ...process.env, ...providerEnv };
	const oauthToken = env.CLAUDE_CODE_OAUTH_TOKEN;
	delete env[CLAUDE_AGENT_AUTH_ENV];
	for (const name of STRIPPED_ENV_VARS) delete env[name];
	if (apiKey) {
		env.ANTHROPIC_API_KEY = apiKey;
		env.ANTHROPIC_BASE_URL = baseUrl;
	} else {
		// Claude Code's own sign-in, or the user's own `claude setup-token` token. Never an API key.
		delete env.ANTHROPIC_API_KEY;
		if (oauthToken) env.CLAUDE_CODE_OAUTH_TOKEN = oauthToken;
		if (baseUrl === DEFAULT_BASE_URL) delete env.ANTHROPIC_BASE_URL;
		else env.ANTHROPIC_BASE_URL = baseUrl;
	}
	env.CLAUDE_AGENT_SDK_CLIENT_APP = "eaon-code";
	env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
	env.DISABLE_AUTOUPDATER = "1";
	// Eaon owns context management and output truncation.
	env.DISABLE_AUTO_COMPACT = "1";
	env.MAX_MCP_OUTPUT_TOKENS = "1000000";
	// Eaon declares its own tools. Deferred loading would hide them behind Claude Code's ToolSearch
	// tool, which is disabled here.
	env.ENABLE_TOOL_SEARCH = "false";
	return env;
}

function createInputQueue(): InputQueue {
	const queue: SDKUserMessage[] = [];
	let wake: (() => void) | undefined;
	let closed = false;
	async function* iterate(): AsyncGenerator<SDKUserMessage> {
		while (!closed) {
			const next = queue.shift();
			if (next) {
				yield next;
				continue;
			}
			await new Promise<void>((resolve) => {
				wake = resolve;
			});
			wake = undefined;
		}
	}
	return {
		iterable: iterate(),
		push(content) {
			queue.push({ type: "user", message: { role: "user", content }, parent_tool_use_id: null });
			wake?.();
		},
		close() {
			closed = true;
			wake?.();
		},
	};
}

interface ToolNameMap {
	toMcp(name: string): string;
	fromMcp(name: string): string;
}

/** MCP tool names allow `[a-zA-Z0-9_-]` and a limited length; map Eaon names onto unique valid ones. */
function createToolNameMap(tools: readonly Tool[]): ToolNameMap {
	const toMcp = new Map<string, string>();
	const fromMcp = new Map<string, string>();
	for (const tool of tools) {
		const base = tool.name.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, MAX_MCP_TOOL_NAME_LENGTH) || "tool";
		let name = base;
		for (let suffix = 2; fromMcp.has(name); suffix++) {
			const tail = `_${suffix}`;
			name = `${base.slice(0, MAX_MCP_TOOL_NAME_LENGTH - tail.length)}${tail}`;
		}
		toMcp.set(tool.name, name);
		fromMcp.set(name, tool.name);
	}
	return {
		toMcp: (name) => toMcp.get(name) ?? name,
		fromMcp: (name) => fromMcp.get(name) ?? name,
	};
}

const fingerprintCache = new WeakMap<Message, string>();

/**
 * Identity of a transcript message, cheap enough to compute for every message on every request.
 * Timestamps tell messages apart; lengths and hashes catch edits.
 */
function fingerprint(message: Message): string {
	const cached = fingerprintCache.get(message);
	if (cached !== undefined) return cached;
	let value: string;
	switch (message.role) {
		case "system":
			value = `s:${message.timestamp}:${shortHash(
				JSON.stringify([
					message.content,
					message.sections ?? null,
					(message.toolsAdded ?? []).map((tool) => [tool.name, tool.description, tool.parameters]),
					message.toolsRemoved ?? null,
				]),
			)}`;
			break;
		case "user":
			value = `u:${message.timestamp}:${
				typeof message.content === "string"
					? message.content.length
					: message.content
							.map((block) => (block.type === "text" ? block.text.length : block.data.length))
							.join(",")
			}`;
			break;
		case "assistant":
			value = `a:${message.timestamp}:${message.responseId ?? ""}`;
			break;
		case "toolResult":
			value = `t:${message.toolCallId}:${message.timestamp}`;
			break;
	}
	fingerprintCache.set(message, value);
	return value;
}

function isPrefix(prefix: readonly string[], values: readonly string[]): boolean {
	if (prefix.length > values.length) return false;
	for (let index = 0; index < prefix.length; index++) {
		if (prefix[index] !== values[index]) return false;
	}
	return true;
}

function toImageBlock(image: ImageContent): ContentBlockParam {
	return {
		type: "image",
		source: {
			type: "base64",
			media_type: image.mimeType as "image/jpeg" | "image/png" | "image/gif" | "image/webp",
			data: image.data,
		},
	};
}

function toUserBlocks(message: UserMessage): ContentBlockParam[] {
	if (typeof message.content === "string") return [{ type: "text", text: message.content }];
	return message.content.map((block) =>
		block.type === "text" ? { type: "text", text: block.text } : toImageBlock(block),
	);
}

function systemUpdateBlock(text: string): ContentBlockParam {
	return { type: "text", text: `<system_update>\n${text}\n</system_update>` };
}

function renderContent(content: string | readonly (TextContent | ImageContent)[]): string {
	if (typeof content === "string") return content;
	return content.map((block) => (block.type === "text" ? block.text : "[image omitted]")).join("\n");
}

/** Earlier conversation as text, for a session that starts in the middle of a conversation. Thinking is left out. */
function renderHistory(messages: readonly Message[]): string | undefined {
	const parts: string[] = [];
	for (const message of messages) {
		if (message.role === "user") {
			parts.push(`<user>\n${renderContent(message.content)}\n</user>`);
		} else if (message.role === "assistant") {
			const lines: string[] = [];
			for (const block of message.content) {
				if (block.type === "text" && block.text.length > 0) lines.push(block.text);
				else if (block.type === "toolCall") {
					lines.push(
						`<tool_call name="${block.name}" id="${block.id}">${JSON.stringify(block.arguments)}</tool_call>`,
					);
				}
			}
			if (lines.length > 0) parts.push(`<assistant>\n${lines.join("\n")}\n</assistant>`);
		} else if (message.role === "toolResult") {
			const error = message.isError ? ' error="true"' : "";
			parts.push(
				`<tool_result name="${message.toolName}" id="${message.toolCallId}"${error}>\n${renderContent(message.content)}\n</tool_result>`,
			);
		}
	}
	if (parts.length === 0) return undefined;
	return [
		"This session continues an earlier conversation. It is replayed below as text; the tool calls in it already ran and their results are shown. Continue from where it ends.",
		"<conversation_history>",
		parts.join("\n\n"),
		"</conversation_history>",
	].join("\n");
}

function toCallToolResult(message: ToolResultMessage): CallToolResult {
	const content: CallToolResult["content"] = message.content.map((block) =>
		block.type === "text"
			? { type: "text", text: block.text }
			: { type: "image", data: block.data, mimeType: block.mimeType },
	);
	if (content.length === 0) content.push({ type: "text", text: message.isError ? "Error" : "(no output)" });
	return { content, isError: message.isError };
}

function toInputSchema(tool: Tool): { type: "object"; [key: string]: unknown } {
	// The JSON round trip drops TypeBox's symbol keys.
	const schema = JSON.parse(JSON.stringify(tool.parameters)) as Record<string, unknown>;
	return { ...schema, type: "object" };
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function mapStopReason(reason: string): { stopReason: StopReason; errorMessage?: string } {
	switch (reason) {
		case "end_turn":
		case "pause_turn":
		case "stop_sequence":
			return { stopReason: "stop" };
		case "tool_use":
			return { stopReason: "toolUse" };
		case "max_tokens":
		case "model_context_window_exceeded":
			return { stopReason: "length" };
		case "refusal":
			return { stopReason: "error", errorMessage: "The model refused to complete the request" };
		default:
			return { stopReason: "error", errorMessage: `Unhandled stop reason: ${reason}` };
	}
}

function mapThinkingLevelToEffort(
	model: Model<"claude-agent-sdk">,
	level: NonNullable<SimpleStreamOptions["reasoning"]>,
): ClaudeAgentEffort {
	const mapped = model.thinkingLevelMap?.[level];
	if (typeof mapped === "string") return mapped as ClaudeAgentEffort;
	switch (level) {
		case "minimal":
		case "low":
			return "low";
		case "medium":
			return "medium";
		default:
			return "high";
	}
}

function createOutput(model: Model<"claude-agent-sdk">): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "pending",
		timestamp: Date.now(),
	};
}

interface InputPlan {
	results: Map<string, CallToolResult>;
	content: ContentBlockParam[];
}

/** How `bridge` continues with `delta`, the messages it has not seen; undefined when it cannot. */
function planDelta(bridge: Bridge, delta: readonly Message[]): InputPlan | undefined {
	const results = new Map<string, CallToolResult>();
	let index = 0;
	if (bridge.state === "awaiting-tools") {
		for (; index < delta.length; index++) {
			const message = delta[index]!;
			if (message.role !== "toolResult") break;
			if (!bridge.toolCalls.has(message.toolCallId) || results.has(message.toolCallId)) return undefined;
			results.set(message.toolCallId, toCallToolResult(message));
		}
		if (results.size !== bridge.toolCalls.size) return undefined;
	} else if (bridge.state !== "idle") {
		return undefined;
	}

	const content: ContentBlockParam[] = [];
	let sawUser = false;
	for (; index < delta.length; index++) {
		const message = delta[index]!;
		if (message.role === "user") {
			sawUser = true;
			content.push(...toUserBlocks(message));
		} else if (message.role === "system") {
			// The session's tool list is fixed at start.
			if ((message.toolsAdded?.length ?? 0) > 0 || (message.toolsRemoved?.length ?? 0) > 0) return undefined;
			const text = renderSystemMessageUpdate(message);
			if (text.length > 0) content.push(systemUpdateBlock(text));
		} else {
			return undefined;
		}
	}
	if (bridge.state === "idle" && !sawUser) return undefined;
	return { results, content };
}

/** First input for a new session: the earlier conversation as text, then the trailing user messages. */
function planFreshInput(messages: readonly Message[]): ContentBlockParam[] {
	let start = messages.length;
	while (start > 0) {
		const role = messages[start - 1]!.role;
		if (role !== "user" && role !== "system") break;
		start--;
	}
	const content: ContentBlockParam[] = [];
	const history = renderHistory(messages.slice(0, start));
	if (history !== undefined) content.push({ type: "text", text: history });
	// The system prompt already holds every system message, so only user messages are sent.
	for (const message of messages.slice(start)) {
		if (message.role === "user") content.push(...toUserBlocks(message));
	}
	if (!messages.slice(start).some((message) => message.role === "user"))
		content.push({ type: "text", text: "Continue." });
	return content;
}

export function createClaudeAgentSdkStreams(streamsOptions: ClaudeAgentSdkStreamsOptions = {}): ClaudeAgentSdkStreams {
	const runQuery: ClaudeAgentQueryFunction = streamsOptions.query ?? ((params) => agentQuery(params));
	const maxSessions = streamsOptions.maxSessions ?? 4;
	const idleTimeoutMs = streamsOptions.idleTimeoutMs ?? 15 * 60_000;
	const bridges = new Set<Bridge>();

	function closeBridge(bridge: Bridge): void {
		if (bridge.state === "closed") return;
		setState(bridge, "closed");
		bridges.delete(bridge);
		if (bridge.idleTimer) clearTimeout(bridge.idleTimer);
		const closedResult: CallToolResult = {
			content: [{ type: "text", text: "The Claude Agent session was closed." }],
			isError: true,
		};
		for (const resolve of bridge.waiters.values()) resolve(closedResult);
		bridge.waiters.clear();
		bridge.input.close();
		try {
			bridge.query.close();
		} catch {
			// Already closed.
		}
	}

	function touch(bridge: Bridge): void {
		bridge.lastUsed = Date.now();
		if (bridge.idleTimer) clearTimeout(bridge.idleTimer);
		bridge.idleTimer = setTimeout(() => {
			if (bridge.state !== "streaming") closeBridge(bridge);
		}, idleTimeoutMs);
		bridge.idleTimer.unref?.();
	}

	function evict(): void {
		while (bridges.size >= maxSessions) {
			let oldest: Bridge | undefined;
			for (const bridge of bridges) {
				if (bridge.state === "streaming") continue;
				if (!oldest || bridge.lastUsed < oldest.lastUsed) oldest = bridge;
			}
			if (!oldest) return;
			closeBridge(oldest);
		}
	}

	function deliverResult(bridge: Bridge, id: string, result: CallToolResult): void {
		const waiter = bridge.waiters.get(id);
		if (waiter) {
			bridge.waiters.delete(id);
			waiter(result);
		} else {
			bridge.results.set(id, result);
		}
	}

	async function callTool(
		bridge: Bridge,
		params: { name: string; _meta?: Record<string, unknown> },
	): Promise<CallToolResult> {
		const metaId = params._meta?.[TOOL_USE_ID_META_KEY];
		let call = typeof metaId === "string" ? bridge.toolCalls.get(metaId) : undefined;
		if (!call) {
			for (const candidate of bridge.toolCalls.values()) {
				if (!candidate.requested && candidate.mcpName === params.name) {
					call = candidate;
					break;
				}
			}
		}
		if (!call || bridge.state === "closed") {
			return { content: [{ type: "text", text: `Unknown tool call: ${params.name}` }], isError: true };
		}
		call.requested = true;
		const ready = bridge.results.get(call.id);
		if (ready) {
			bridge.results.delete(call.id);
			return ready;
		}
		const id = call.id;
		return new Promise((resolve) => bridge.waiters.set(id, resolve));
	}

	function createMcpServer(bridge: Bridge, tools: readonly Tool[]): McpServer {
		const server = new McpServer({ name: MCP_SERVER_NAME, version: "1.0.0" }, { capabilities: { tools: {} } });
		server.server.setRequestHandler(ListToolsRequestSchema, async () => ({
			tools: tools.map((tool) => ({
				name: bridge.toolNames.toMcp(tool.name),
				description: tool.description,
				inputSchema: toInputSchema(tool),
			})),
		}));
		server.server.setRequestHandler(CallToolRequestSchema, (request) => callTool(bridge, request.params));
		return server;
	}

	async function pump(bridge: Bridge): Promise<void> {
		try {
			for await (const message of bridge.query) {
				if (bridge.state === "closed") return;
				if (message.type === "system" && message.subtype === "init") {
					bridge.planBilled = message.apiKeySource === "none";
				}
				if (message.type === "result" && bridge.ignoredResults > 0) {
					bridge.ignoredResults--;
					continue;
				}
				if (bridge.turn && !bridge.turn.finished) {
					bridge.turn.handle(message);
				} else if (message.type === "stream_event" && message.parent_tool_use_id === null) {
					// The SDK started a model response no Eaon request is waiting for. The session no
					// longer matches Eaon's transcript.
					closeBridge(bridge);
					return;
				}
			}
			bridge.turn?.fail(new Error(`Claude Agent session ended unexpectedly${stderrSuffix(bridge)}`));
		} catch (error) {
			if (bridge.state !== "closed") bridge.turn?.fail(new Error(`${errorText(error)}${stderrSuffix(bridge)}`));
		} finally {
			closeBridge(bridge);
		}
	}

	function stderrSuffix(bridge: Bridge): string {
		const tail = bridge.stderr.trim();
		return tail.length > 0 ? `\n${tail}` : "";
	}

	function createBridge(
		model: Model<"claude-agent-sdk">,
		context: TranscriptContext,
		options: ClaudeAgentSdkOptions | undefined,
		key: string,
		apiKey: string | undefined,
	): Bridge {
		evict();
		const tools = getCurrentTools(context.messages);
		const thinkingEnabled = options?.thinkingEnabled === true || model.thinkingLevelMap?.off === null;
		const bridge: Bridge = {
			key,
			query: undefined as unknown as ClaudeAgentQuery,
			input: createInputQueue(),
			toolNames: createToolNameMap(tools),
			fingerprints: [],
			state: "idle",
			model: model.id,
			effort: thinkingEnabled ? options?.effort : undefined,
			turn: undefined,
			toolCalls: new Map(),
			results: new Map(),
			waiters: new Map(),
			ignoredResults: 0,
			lastUsed: Date.now(),
			idleTimer: undefined,
			stderr: "",
			child: undefined,
			planBilled: false,
		};
		const agentOptions: AgentOptions = {
			model: model.id,
			systemPrompt: getCurrentSystemPrompt(context.messages),
			tools: [],
			mcpServers: {
				[MCP_SERVER_NAME]: { type: "sdk", name: MCP_SERVER_NAME, instance: createMcpServer(bridge, tools) },
			},
			strictMcpConfig: true,
			settingSources: [],
			persistSession: false,
			includePartialMessages: true,
			verbatimPrompts: true,
			permissionMode: "default",
			canUseTool: async (toolName, input) =>
				toolName.startsWith(MCP_TOOL_PREFIX)
					? { behavior: "allow", updatedInput: input }
					: { behavior: "deny", message: `Tool ${toolName} is not available.` },
			thinking: thinkingEnabled ? { type: "adaptive", display: "summarized" } : { type: "disabled" },
			...(bridge.effort ? { effort: bridge.effort } : {}),
			env: buildEnv(model.baseUrl, apiKey, options?.env),
			// With an API key, bare mode never reads Claude.ai OAuth credentials or the keychain. Without
			// one, Claude Code authenticates with its own login.
			extraArgs: apiKey ? { bare: null } : {},
			// Same as the SDK's own spawn, but the bridge holds the child so it can unref it when idle.
			spawnClaudeCodeProcess: ({ command, args, cwd, env, signal }) => {
				const child = spawn(command, args, {
					cwd,
					env,
					signal,
					stdio: ["pipe", "pipe", "pipe"],
					windowsHide: true,
				});
				child.stderr.setEncoding("utf8");
				child.stderr.on("data", (data: string) => {
					bridge.stderr = (bridge.stderr + data).slice(-STDERR_TAIL_CHARS);
				});
				bridge.child = child;
				holdProcess(bridge);
				return child;
			},
		};
		bridge.query = runQuery({ prompt: bridge.input.iterable, options: agentOptions });
		bridges.add(bridge);
		void pump(bridge);
		return bridge;
	}

	function createTurn(
		bridge: Bridge,
		model: Model<"claude-agent-sdk">,
		events: AssistantMessageEventStream,
		output: AssistantMessage,
		contextFingerprints: readonly string[],
		signal: AbortSignal | undefined,
	): Turn {
		const blocks = new Map<number, { contentIndex: number; arguments?: ToolCallArgumentsStream }>();
		let finished = false;
		let assistantError: string | undefined;
		let onAbort: (() => void) | undefined;

		const finish = () => {
			finished = true;
			if (onAbort) signal?.removeEventListener("abort", onAbort);
			if (bridge.turn === turn) bridge.turn = undefined;
		};

		const fail = (error: unknown, reason: "error" | "aborted" = "error") => {
			if (finished) return;
			finish();
			output.stopReason = reason;
			output.errorMessage = reason === "aborted" ? "Request was aborted" : errorText(error);
			events.push({ type: "error", reason, error: output });
			events.end();
			closeBridge(bridge);
		};

		const complete = () => {
			if (output.stopReason === "pending") {
				fail(new Error("Claude Agent response ended without a stop reason"));
				return;
			}
			if (output.stopReason === "error" || output.stopReason === "aborted") {
				fail(new Error(output.errorMessage ?? "An unknown error occurred"));
				return;
			}
			const reason = output.stopReason;
			finish();
			bridge.fingerprints = [...contextFingerprints, fingerprint(output)];
			bridge.toolCalls = new Map();
			bridge.results.clear();
			if (reason === "toolUse") {
				setState(bridge, "awaiting-tools");
				for (const block of output.content) {
					if (block.type === "toolCall") {
						bridge.toolCalls.set(block.id, {
							id: block.id,
							mcpName: bridge.toolNames.toMcp(block.name),
							requested: false,
						});
					}
				}
			} else if (reason === "stop") {
				setState(bridge, "idle");
				bridge.ignoredResults++;
			} else {
				// The SDK may continue on its own after a length stop; Eaon decides instead.
				closeBridge(bridge);
			}
			touch(bridge);
			events.push({ type: "done", reason, message: output });
			events.end();
		};

		const updateUsage = (usage: {
			input_tokens?: number | null;
			output_tokens?: number | null;
			cache_read_input_tokens?: number | null;
			cache_creation_input_tokens?: number | null;
		}) => {
			if (usage.input_tokens != null) output.usage.input = usage.input_tokens;
			if (usage.output_tokens != null) output.usage.output = usage.output_tokens;
			if (usage.cache_read_input_tokens != null) output.usage.cacheRead = usage.cache_read_input_tokens;
			if (usage.cache_creation_input_tokens != null) output.usage.cacheWrite = usage.cache_creation_input_tokens;
			output.usage.totalTokens =
				output.usage.input + output.usage.output + output.usage.cacheRead + output.usage.cacheWrite;
			output.usage.cost = bridge.planBilled
				? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
				: calculateCost(model, output.usage);
		};

		const handleEvent = (event: BetaRawMessageStreamEvent) => {
			if (event.type === "message_start") {
				if (output.content.length > 0) {
					fail(new Error("Claude Agent started a second response within one request"));
					return;
				}
				output.responseId = event.message.id;
				if (event.message.model !== model.id) output.responseModel = event.message.model;
				updateUsage(event.message.usage);
			} else if (event.type === "content_block_start") {
				const block = event.content_block;
				if (block.type === "text") {
					output.content.push({ type: "text", text: block.text ?? "" });
					blocks.set(event.index, { contentIndex: output.content.length - 1 });
					events.push({ type: "text_start", contentIndex: output.content.length - 1, partial: output });
				} else if (block.type === "thinking") {
					output.content.push({
						type: "thinking",
						thinking: block.thinking ?? "",
						thinkingSignature: block.signature ?? "",
					});
					blocks.set(event.index, { contentIndex: output.content.length - 1 });
					events.push({ type: "thinking_start", contentIndex: output.content.length - 1, partial: output });
				} else if (block.type === "redacted_thinking") {
					output.content.push({
						type: "thinking",
						thinking: "[Reasoning redacted]",
						thinkingSignature: block.data,
						redacted: true,
					});
					blocks.set(event.index, { contentIndex: output.content.length - 1 });
					events.push({ type: "thinking_start", contentIndex: output.content.length - 1, partial: output });
				} else if (block.type === "tool_use") {
					const mcpName = block.name.startsWith(MCP_TOOL_PREFIX)
						? block.name.slice(MCP_TOOL_PREFIX.length)
						: block.name;
					output.content.push({
						type: "toolCall",
						id: block.id,
						name: bridge.toolNames.fromMcp(mcpName),
						arguments: {},
					});
					blocks.set(event.index, {
						contentIndex: output.content.length - 1,
						arguments: new ToolCallArgumentsStream(),
					});
					events.push({ type: "toolcall_start", contentIndex: output.content.length - 1, partial: output });
				}
			} else if (event.type === "content_block_delta") {
				const open = blocks.get(event.index);
				const block = open === undefined ? undefined : output.content[open.contentIndex];
				if (!open || !block) return;
				const delta = event.delta;
				if (delta.type === "text_delta" && block.type === "text") {
					block.text += delta.text;
					events.push({ type: "text_delta", contentIndex: open.contentIndex, delta: delta.text, partial: output });
				} else if (delta.type === "thinking_delta" && block.type === "thinking") {
					block.thinking += delta.thinking;
					events.push({
						type: "thinking_delta",
						contentIndex: open.contentIndex,
						delta: delta.thinking,
						partial: output,
					});
				} else if (delta.type === "signature_delta" && block.type === "thinking") {
					block.thinkingSignature = (block.thinkingSignature ?? "") + delta.signature;
				} else if (delta.type === "input_json_delta" && block.type === "toolCall" && open.arguments) {
					block.arguments = open.arguments.append(delta.partial_json);
					events.push({
						type: "toolcall_delta",
						contentIndex: open.contentIndex,
						delta: delta.partial_json,
						partial: output,
					});
				}
			} else if (event.type === "content_block_stop") {
				const open = blocks.get(event.index);
				blocks.delete(event.index);
				const block = open === undefined ? undefined : output.content[open.contentIndex];
				if (!open || !block) return;
				if (block.type === "text") {
					events.push({ type: "text_end", contentIndex: open.contentIndex, content: block.text, partial: output });
				} else if (block.type === "thinking") {
					events.push({
						type: "thinking_end",
						contentIndex: open.contentIndex,
						content: block.thinking,
						partial: output,
					});
				} else if (open.arguments) {
					const toolCall: ToolCall = Object.assign(block, open.arguments.finish());
					events.push({ type: "toolcall_end", contentIndex: open.contentIndex, toolCall, partial: output });
				}
			} else if (event.type === "message_delta") {
				if (event.delta.stop_reason) {
					output.rawStopReason = event.delta.stop_reason;
					const mapped = mapStopReason(event.delta.stop_reason);
					output.stopReason = mapped.stopReason;
					if (mapped.errorMessage) output.errorMessage = mapped.errorMessage;
				}
				updateUsage(event.usage);
				const thinkingTokens = event.usage.output_tokens_details?.thinking_tokens;
				if (thinkingTokens != null) output.usage.reasoning = thinkingTokens;
			} else if (event.type === "message_stop") {
				complete();
			}
		};

		const turn: Turn = {
			get finished() {
				return finished;
			},
			fail,
			handle(message) {
				if (message.type === "stream_event") {
					if (message.parent_tool_use_id === null) handleEvent(message.event);
				} else if (message.type === "system" && message.subtype === "api_retry") {
					if (isPermanentApiStatus(message.error_status)) {
						fail(new Error(`Claude Agent API error ${message.error_status}: ${message.error}`));
					}
				} else if (message.type === "assistant" && message.parent_tool_use_id === null && message.error) {
					const text = message.message.content
						.map((block) => (block.type === "text" ? block.text : ""))
						.join("")
						.trim();
					assistantError = text.length > 0 ? text : message.error;
				} else if (message.type === "result") {
					// The SDK turn ended without the model response this request waits for.
					const detail =
						message.subtype === "success"
							? message.is_error
								? message.result
								: undefined
							: message.errors.join("\n");
					fail(
						new Error(
							assistantError ?? (detail || `Claude Agent turn ended without a response (${message.subtype})`),
						),
					);
				}
			},
		};

		if (signal) {
			onAbort = () => fail(undefined, "aborted");
			signal.addEventListener("abort", onAbort, { once: true });
		}
		return turn;
	}

	function acquire(
		model: Model<"claude-agent-sdk">,
		context: TranscriptContext,
		options: ClaudeAgentSdkOptions | undefined,
		apiKey: string | undefined,
		contextFingerprints: readonly string[],
	): { bridge: Bridge; plan: InputPlan; fresh: boolean } {
		const thinkingEnabled = options?.thinkingEnabled === true || model.thinkingLevelMap?.off === null;
		const key = shortHash(
			JSON.stringify([apiKey, model.baseUrl, thinkingEnabled, options?.env ?? null, model.provider]),
		);
		const candidates = [...bridges].sort((left, right) => right.lastUsed - left.lastUsed);
		for (const bridge of candidates) {
			if (bridge.key !== key || bridge.state === "streaming" || bridge.state === "closed") continue;
			if (!isPrefix(bridge.fingerprints, contextFingerprints)) continue;
			const plan = planDelta(bridge, context.messages.slice(bridge.fingerprints.length));
			if (plan) return { bridge, plan, fresh: false };
			// This conversation moved on in a way the session cannot follow.
			closeBridge(bridge);
		}
		const bridge = createBridge(model, context, options, key, apiKey);
		return { bridge, plan: { results: new Map(), content: planFreshInput(context.messages) }, fresh: true };
	}

	const stream: StreamFunction<"claude-agent-sdk", ClaudeAgentSdkOptions> = (model, context, options) => {
		const events = new AssistantMessageEventStream();
		const output = createOutput(model);
		let turn: Turn | undefined;

		const run = async () => {
			const apiKey = options?.apiKey || undefined;
			if (!apiKey && !usesClaudeCodeLogin(options)) throw new Error(`No API key for provider: ${model.provider}`);
			if (options?.signal?.aborted) throw new Error("Request was aborted");
			const contextFingerprints = context.messages.map(fingerprint);
			const { bridge, plan, fresh } = acquire(model, context, options, apiKey, contextFingerprints);
			turn = createTurn(bridge, model, events, output, contextFingerprints, options?.signal);
			bridge.turn = turn;
			setState(bridge, "streaming");
			touch(bridge);
			events.push({ type: "start", partial: output });

			if (!fresh) {
				if (bridge.model !== model.id) {
					await bridge.query.setModel(model.id);
					bridge.model = model.id;
				}
				const effort =
					options?.thinkingEnabled === true || model.thinkingLevelMap?.off === null ? options?.effort : undefined;
				if (bridge.effort !== effort) {
					await bridge.query.applyFlagSettings({ effortLevel: effort ?? null });
					bridge.effort = effort;
				}
			}
			if (turn.finished) return;
			for (const [id, result] of plan.results) deliverResult(bridge, id, result);
			if (plan.content.length > 0) bridge.input.push(plan.content);
		};

		run().catch((error: unknown) => {
			const reason = options?.signal?.aborted ? "aborted" : "error";
			if (turn) {
				turn.fail(error, reason);
				return;
			}
			output.stopReason = reason;
			output.errorMessage = errorText(error);
			events.push({ type: "error", reason, error: output });
			events.end();
		});
		return events;
	};

	const streamSimple: StreamFunction<"claude-agent-sdk", SimpleStreamOptions> = (model, context, options) => {
		if (!options || (!options.apiKey && !usesClaudeCodeLogin(options))) {
			throw new Error(`No API key for provider: ${model.provider}`);
		}
		return stream(model, context, {
			...options,
			thinkingEnabled: options.reasoning !== undefined,
			effort: options.reasoning ? mapThinkingLevelToEffort(model, options.reasoning) : undefined,
		});
	};

	return {
		stream,
		streamSimple,
		closeAll() {
			for (const bridge of [...bridges]) closeBridge(bridge);
		},
	};
}

const defaultStreams = createClaudeAgentSdkStreams();

export const stream = defaultStreams.stream;
export const streamSimple = defaultStreams.streamSimple;

/** Ask Claude Code which account its own login uses. Starts the SDK process without sending a model request. */
export async function getClaudeCodeAccount(signal: AbortSignal): Promise<AccountInfo> {
	const input = createInputQueue();
	const session = agentQuery({
		prompt: input.iterable,
		options: {
			env: buildEnv(DEFAULT_BASE_URL, undefined, undefined),
			tools: [],
			settingSources: [],
			strictMcpConfig: true,
			persistSession: false,
		},
	});
	try {
		return await raceWithAbortSignal(
			session.accountInfo(),
			AbortSignal.any([signal, AbortSignal.timeout(ACCOUNT_CHECK_TIMEOUT_MS)]),
		);
	} finally {
		input.close();
		session.close();
	}
}
