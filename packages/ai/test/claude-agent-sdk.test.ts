import type {
	Options as AgentOptions,
	McpSdkServerConfigWithInstance,
	SDKMessage,
	SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	CLAUDE_AGENT_AUTH_ENV,
	CLAUDE_AGENT_CLAUDE_CODE_LOGIN,
	type ClaudeCodeAccount,
	getClaudeCodeAccount,
} from "../src/api/claude-agent-sdk.lazy.ts";
import {
	type ClaudeAgentQuery,
	type ClaudeAgentQueryFunction,
	type ClaudeAgentSdkStreams,
	createClaudeAgentSdkStreams,
} from "../src/api/claude-agent-sdk.ts";
import type { AuthEvent, AuthPrompt } from "../src/auth/types.ts";
import { claudeAgentProvider } from "../src/providers/claude-agent.ts";
import type { AssistantMessage, Message, Model, Tool, ToolResultMessage, UserMessage } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

// The Claude Code login check starts the real SDK process; tests answer it instead.
vi.mock("../src/api/claude-agent-sdk.lazy.ts", async (importOriginal) => ({
	...(await importOriginal<object>()),
	getClaudeCodeAccount: vi.fn<(signal: AbortSignal) => Promise<ClaudeCodeAccount>>(),
}));

const CLAUDE_CODE_LOGIN_ENV = { [CLAUDE_AGENT_AUTH_ENV]: CLAUDE_AGENT_CLAUDE_CODE_LOGIN };

interface FakeSession {
	options: AgentOptions;
	client: Client;
	ready: Promise<void>;
	closed: boolean;
	modelCalls: (string | undefined)[];
	flagSettings: unknown[];
	nextInput(): Promise<SDKUserMessage>;
	emit(message: object): void;
	respond(events: object[], options?: { result?: boolean }): void;
}

function createFakeAgent() {
	const sessions: FakeSession[] = [];
	const sessionWaiters: ((session: FakeSession) => void)[] = [];
	let handedOut = 0;

	const query: ClaudeAgentQueryFunction = ({ prompt, options }) => {
		const output: SDKMessage[] = [];
		let wakeOutput: (() => void) | undefined;
		const inputs: SDKUserMessage[] = [];
		const inputWaiters: ((message: SDKUserMessage) => void)[] = [];

		const client = new Client({ name: "fake-agent", version: "1.0.0" });
		const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
		const server = options.mcpServers?.eaon as McpSdkServerConfigWithInstance;
		const ready = (async () => {
			await server.instance.connect(serverTransport);
			await client.connect(clientTransport);
		})();

		void (async () => {
			for await (const message of prompt) {
				const waiter = inputWaiters.shift();
				if (waiter) waiter(message);
				else inputs.push(message);
			}
		})();

		const session: FakeSession = {
			options,
			client,
			ready,
			closed: false,
			modelCalls: [],
			flagSettings: [],
			nextInput() {
				const queued = inputs.shift();
				if (queued) return Promise.resolve(queued);
				return new Promise((resolve) => inputWaiters.push(resolve));
			},
			emit(message) {
				output.push(message as SDKMessage);
				wakeOutput?.();
			},
			respond(events, respondOptions) {
				for (const event of events) {
					session.emit({ type: "stream_event", event, parent_tool_use_id: null, uuid: "u", session_id: "s" });
				}
				if (respondOptions?.result) {
					session.emit({
						type: "result",
						subtype: "success",
						is_error: false,
						result: "",
						errors: [],
						uuid: "u",
						session_id: "s",
					});
				}
			},
		};

		async function* iterate(): AsyncGenerator<SDKMessage> {
			while (!session.closed) {
				const next = output.shift();
				if (next) {
					yield next;
					continue;
				}
				await new Promise<void>((resolve) => {
					wakeOutput = resolve;
				});
			}
		}

		const handle: ClaudeAgentQuery = {
			[Symbol.asyncIterator]: iterate,
			setModel: async (model) => {
				session.modelCalls.push(model);
			},
			applyFlagSettings: async (settings) => {
				session.flagSettings.push(settings);
			},
			close: () => {
				session.closed = true;
				wakeOutput?.();
			},
		};

		sessions.push(session);
		sessionWaiters.shift()?.(session);
		return handle;
	};

	return {
		query,
		sessions,
		/** Sessions in creation order, each handed out once. */
		nextSession(): Promise<FakeSession> {
			const index = handedOut++;
			const existing = sessions[index];
			if (existing) return Promise.resolve(existing);
			return new Promise((resolve) => sessionWaiters.push(resolve));
		},
	};
}

function messageStart(id: string) {
	return {
		type: "message_start",
		message: {
			id,
			type: "message",
			role: "assistant",
			model: "claude-opus-5-5",
			content: [],
			stop_reason: null,
			stop_sequence: null,
			usage: { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: 20, cache_creation_input_tokens: 30 },
		},
	};
}

function textResponse(id: string, text: string): object[] {
	return [
		messageStart(id),
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } },
		{ type: "message_stop" },
	];
}

function toolResponse(id: string, calls: { id: string; name: string; json: string }[]): object[] {
	return [
		messageStart(id),
		{ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Reading it." } },
		{ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig" } },
		{ type: "content_block_stop", index: 0 },
		...calls.flatMap((call, offset) => [
			{
				type: "content_block_start",
				index: offset + 1,
				content_block: { type: "tool_use", id: call.id, name: call.name, input: {} },
			},
			{
				type: "content_block_delta",
				index: offset + 1,
				delta: { type: "input_json_delta", partial_json: call.json },
			},
			{ type: "content_block_stop", index: offset + 1 },
		]),
		{ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 7 } },
		{ type: "message_stop" },
	];
}

const readTool: Tool = {
	name: "read",
	description: "Read a file",
	parameters: Type.Object({ path: Type.String() }),
};
const dottedTool: Tool = {
	name: "my.tool",
	description: "A tool with a dotted name",
	parameters: Type.Object({}),
};

function getModel(): Model<"claude-agent-sdk"> {
	const model = claudeAgentProvider()
		.getModels()
		.find((entry) => entry.id === "claude-opus-5-5");
	if (!model) throw new Error("claude-opus-5-5 missing from the claude-agent provider");
	return model;
}

function context(messages: Message[], tools: Tool[] = [readTool, dottedTool]) {
	return normalizeContext({ systemPrompt: "You are Eaon.", tools, messages });
}

function user(text: string, timestamp: number): UserMessage {
	return { role: "user", content: text, timestamp };
}

describe("claude-agent-sdk", () => {
	let api: ClaudeAgentSdkStreams | undefined;

	afterEach(() => {
		api?.closeAll();
		api = undefined;
		vi.unstubAllEnvs();
	});

	it("lists adaptive-thinking Claude models without dated snapshots", () => {
		const ids = claudeAgentProvider()
			.getModels()
			.map((model) => model.id);
		expect(ids).toContain("claude-opus-5-5");
		expect(ids).toContain("claude-sonnet-5-5");
		expect(ids).not.toContain("claude-haiku-4-5");
		expect(ids.some((id) => /-\d{8}$/.test(id))).toBe(false);
		for (const model of claudeAgentProvider().getModels()) {
			expect(model.api).toBe("claude-agent-sdk");
			expect(model.provider).toBe("claude-agent");
			expect(model.compat).toBeUndefined();
		}
	});

	it("starts an API key session in bare mode with Eaon tools over MCP", async () => {
		vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "oauth-token");
		vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "oauth-token");
		vi.stubEnv("CLAUDE_CODE_ENTRYPOINT", "cli");
		const fake = createFakeAgent();
		api = createClaudeAgentSdkStreams({ query: fake.query });
		const response = api.streamSimple(getModel(), context([user("hi", 1)]), {
			apiKey: "sk-test",
			reasoning: "xhigh",
		});
		const session = await fake.nextSession();
		await session.ready;

		expect(session.options).toMatchObject({
			model: "claude-opus-5-5",
			systemPrompt: "You are Eaon.",
			tools: [],
			strictMcpConfig: true,
			settingSources: [],
			persistSession: false,
			includePartialMessages: true,
			extraArgs: { bare: null },
			thinking: { type: "adaptive", display: "summarized" },
			effort: "xhigh",
		});
		expect(session.options.env?.ANTHROPIC_API_KEY).toBe("sk-test");
		expect(session.options.env?.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
		expect(session.options.env?.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
		expect(session.options.env?.CLAUDE_CODE_ENTRYPOINT).toBeUndefined();
		expect(session.options.env?.ENABLE_TOOL_SEARCH).toBe("false");

		const listed = await session.client.listTools();
		expect(listed.tools.map((tool) => tool.name)).toEqual(["read", "my_tool"]);
		expect(listed.tools[0]?.inputSchema).toMatchObject({ type: "object", required: ["path"] });

		const input = await session.nextInput();
		expect(input.message.content).toEqual([{ type: "text", text: "hi" }]);
		session.respond(textResponse("msg_1", "hello"), { result: true });

		const message = await response.result();
		expect(message.stopReason).toBe("stop");
		expect(message.content).toEqual([{ type: "text", text: "hello" }]);
		expect(message.responseId).toBe("msg_1");
		expect(message.usage).toMatchObject({ input: 10, output: 5, cacheRead: 20, cacheWrite: 30, totalTokens: 65 });
		expect(message.usage.cost.total).toBeGreaterThan(0);
	});

	it("runs tool calls and follow-ups through one session", async () => {
		const fake = createFakeAgent();
		api = createClaudeAgentSdkStreams({ query: fake.query });
		const model = getModel();
		const user1 = user("read a.txt", 1);

		const first = api.stream(model, context([user1]), { apiKey: "sk-test" });
		const session = await fake.nextSession();
		await session.ready;
		await session.nextInput();
		session.respond(
			toolResponse("msg_1", [
				{ id: "toolu_1", name: "mcp__eaon__read", json: '{"path":"a.txt"}' },
				{ id: "toolu_2", name: "mcp__eaon__my_tool", json: "{}" },
			]),
		);
		const assistant1 = await first.result();
		expect(assistant1.stopReason).toBe("toolUse");
		expect(assistant1.content).toEqual([
			{ type: "thinking", thinking: "Reading it.", thinkingSignature: "sig" },
			{ type: "toolCall", id: "toolu_1", name: "read", arguments: { path: "a.txt" } },
			{ type: "toolCall", id: "toolu_2", name: "my.tool", arguments: {} },
		]);

		// The SDK runs tools one at a time; the first call waits for Eaon's next request.
		const call1 = session.client.callTool({
			name: "read",
			arguments: { path: "a.txt" },
			_meta: { "claudecode/toolUseId": "toolu_1" },
		});
		const results: ToolResultMessage[] = [
			{
				role: "toolResult",
				toolCallId: "toolu_1",
				toolName: "read",
				content: [{ type: "text", text: "file body" }],
				isError: false,
				timestamp: 2,
			},
			{ role: "toolResult", toolCallId: "toolu_2", toolName: "my.tool", content: [], isError: true, timestamp: 3 },
		];
		const steer = user("also check b.txt", 4);
		const second = api.stream(model, context([user1, assistant1, ...results, steer]), { apiKey: "sk-test" });
		await expect(call1).resolves.toMatchObject({ content: [{ type: "text", text: "file body" }], isError: false });
		await expect(
			session.client.callTool({ name: "my_tool", arguments: {}, _meta: { "claudecode/toolUseId": "toolu_2" } }),
		).resolves.toMatchObject({ content: [{ type: "text", text: "Error" }], isError: true });
		// A user message sent with tool results reaches the session as steering input.
		expect((await session.nextInput()).message.content).toEqual([{ type: "text", text: "also check b.txt" }]);

		session.respond(textResponse("msg_2", "done"), { result: true });
		const assistant2 = await second.result();
		expect(assistant2.stopReason).toBe("stop");

		const third = api.stream(model, context([user1, assistant1, ...results, steer, assistant2, user("thanks", 5)]), {
			apiKey: "sk-test",
		});
		expect((await session.nextInput()).message.content).toEqual([{ type: "text", text: "thanks" }]);
		session.respond(textResponse("msg_3", "welcome"), { result: true });
		expect((await third.result()).stopReason).toBe("stop");
		expect(fake.sessions).toHaveLength(1);
	});

	it("applies model and effort changes to a live session", async () => {
		const fake = createFakeAgent();
		api = createClaudeAgentSdkStreams({ query: fake.query });
		const model = getModel();
		const sonnet = claudeAgentProvider()
			.getModels()
			.find((entry) => entry.id === "claude-sonnet-5-5")!;
		const user1 = user("hi", 1);

		const first = api.streamSimple(model, context([user1]), { apiKey: "sk-test", reasoning: "high" });
		const session = await fake.nextSession();
		await session.ready;
		await session.nextInput();
		session.respond(textResponse("msg_1", "hello"), { result: true });
		const assistant1 = await first.result();

		const second = api.streamSimple(sonnet, context([user1, assistant1, user("again", 2)]), {
			apiKey: "sk-test",
			reasoning: "low",
		});
		await session.nextInput();
		expect(session.modelCalls).toEqual(["claude-sonnet-5-5"]);
		expect(session.flagSettings).toEqual([{ effortLevel: "low" }]);
		session.respond(textResponse("msg_2", "hi again"), { result: true });
		expect((await second.result()).stopReason).toBe("stop");
		expect(fake.sessions).toHaveLength(1);
	});

	it("replays history as text when no session can continue the conversation", async () => {
		const fake = createFakeAgent();
		api = createClaudeAgentSdkStreams({ query: fake.query });
		const earlier: AssistantMessage = {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "secret reasoning" },
				{ type: "text", text: "Earlier answer" },
			],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-opus-5-5",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 2,
		};
		const response = api.stream(getModel(), context([user("first", 1), earlier, user("second", 3)]), {
			apiKey: "sk-test",
		});
		const session = await fake.nextSession();
		const input = await session.nextInput();
		const content = input.message.content;
		expect(Array.isArray(content)).toBe(true);
		const blocks = content as { type: string; text?: string }[];
		expect(blocks).toHaveLength(2);
		expect(blocks[0]?.text).toContain("<conversation_history>");
		expect(blocks[0]?.text).toContain("<user>\nfirst\n</user>");
		expect(blocks[0]?.text).toContain("Earlier answer");
		expect(blocks[0]?.text).not.toContain("secret reasoning");
		expect(blocks[1]).toEqual({ type: "text", text: "second" });
		session.respond(textResponse("msg_1", "ok"), { result: true });
		expect((await response.result()).stopReason).toBe("stop");
	});

	it("starts a new session when the transcript diverges", async () => {
		const fake = createFakeAgent();
		api = createClaudeAgentSdkStreams({ query: fake.query });
		const model = getModel();
		const first = api.stream(model, context([user("hi", 1)]), { apiKey: "sk-test" });
		const session = await fake.nextSession();
		await session.nextInput();
		session.respond(textResponse("msg_1", "hello"), { result: true });
		await first.result();

		// Same conversation start, but the first reply is gone (for example after a branch).
		const second = api.stream(model, context([user("hi", 1), user("different", 2)]), { apiKey: "sk-test" });
		const replacement = await fake.nextSession();
		// The original session stays available for its own branch until the pool or idle timer closes it.
		expect(session.closed).toBe(false);
		expect((await replacement.nextInput()).message.content).toEqual([
			{ type: "text", text: "hi" },
			{ type: "text", text: "different" },
		]);
		replacement.respond(textResponse("msg_2", "ok"), { result: true });
		expect((await second.result()).stopReason).toBe("stop");
	});

	it("fails fast on permanent API errors the SDK would retry", async () => {
		const fake = createFakeAgent();
		api = createClaudeAgentSdkStreams({ query: fake.query });
		const response = api.stream(getModel(), context([user("hi", 1)]), { apiKey: "sk-bad" });
		const session = await fake.nextSession();
		await session.nextInput();
		session.emit({
			type: "system",
			subtype: "api_retry",
			attempt: 1,
			max_retries: 10,
			retry_delay_ms: 600,
			error_status: 401,
			error: "authentication_failed",
			uuid: "u",
			session_id: "s",
		});
		const message = await response.result();
		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toContain("401");
		expect(session.closed).toBe(true);
	});

	it("reports an SDK turn that ends without a model response", async () => {
		const fake = createFakeAgent();
		api = createClaudeAgentSdkStreams({ query: fake.query });
		const response = api.stream(getModel(), context([user("hi", 1)]), { apiKey: "sk-test" });
		const session = await fake.nextSession();
		await session.nextInput();
		session.emit({
			type: "assistant",
			message: { content: [{ type: "text", text: "API Error: 400 bad request" }] },
			parent_tool_use_id: null,
			error: "invalid_request",
			uuid: "u",
			session_id: "s",
		});
		session.emit({
			type: "result",
			subtype: "success",
			is_error: true,
			result: "API Error",
			uuid: "u",
			session_id: "s",
		});
		const message = await response.result();
		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toBe("API Error: 400 bad request");
	});

	it("closes the session on abort", async () => {
		const fake = createFakeAgent();
		api = createClaudeAgentSdkStreams({ query: fake.query });
		const controller = new AbortController();
		const response = api.stream(getModel(), context([user("hi", 1)]), {
			apiKey: "sk-test",
			signal: controller.signal,
		});
		const session = await fake.nextSession();
		await session.nextInput();
		controller.abort();
		const message = await response.result();
		expect(message.stopReason).toBe("aborted");
		expect(session.closed).toBe(true);
	});

	it("runs on Claude Code's own login when the user chose it", async () => {
		vi.stubEnv("ANTHROPIC_API_KEY", "sk-from-env");
		vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "gateway-token");
		vi.stubEnv("ANTHROPIC_BASE_URL", "https://proxy.example");
		vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "own-setup-token");
		const fake = createFakeAgent();
		api = createClaudeAgentSdkStreams({ query: fake.query });
		const response = api.streamSimple(getModel(), context([user("hi", 1)]), {
			env: CLAUDE_CODE_LOGIN_ENV,
			reasoning: "high",
		});
		const session = await fake.nextSession();
		await session.nextInput();

		expect(session.options.extraArgs).toEqual({});
		const env = session.options.env ?? {};
		expect(env.ANTHROPIC_API_KEY).toBeUndefined();
		expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
		expect(env.ANTHROPIC_BASE_URL).toBeUndefined();
		expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe("own-setup-token");
		expect(env[CLAUDE_AGENT_AUTH_ENV]).toBeUndefined();

		// "none": Claude Code uses its claude.ai login, so the plan pays, not per-token billing.
		session.emit({ type: "system", subtype: "init", apiKeySource: "none", uuid: "u", session_id: "s" });
		session.respond(textResponse("msg_1", "hello"), { result: true });
		const message = await response.result();
		expect(message.stopReason).toBe("stop");
		expect(message.usage).toMatchObject({ input: 10, output: 5, totalTokens: 65 });
		expect(message.usage.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 });
	});

	it("uses an API key over a stored Claude Code login choice", async () => {
		const fake = createFakeAgent();
		api = createClaudeAgentSdkStreams({ query: fake.query });
		const response = api.stream(getModel(), context([user("hi", 1)]), {
			apiKey: "sk-test",
			env: CLAUDE_CODE_LOGIN_ENV,
		});
		const session = await fake.nextSession();
		await session.nextInput();
		expect(session.options.extraArgs).toEqual({ bare: null });
		expect(session.options.env?.ANTHROPIC_API_KEY).toBe("sk-test");
		session.emit({ type: "system", subtype: "init", apiKeySource: "ANTHROPIC_API_KEY", uuid: "u", session_id: "s" });
		session.respond(textResponse("msg_1", "hello"), { result: true });
		expect((await response.result()).usage.cost.total).toBeGreaterThan(0);
	});

	it("requires an API key", async () => {
		const fake = createFakeAgent();
		api = createClaudeAgentSdkStreams({ query: fake.query });
		expect(() => api?.streamSimple(getModel(), context([user("hi", 1)]), {})).toThrow(
			"No API key for provider: claude-agent",
		);
		const message = await api.stream(getModel(), context([user("hi", 1)])).result();
		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toBe("No API key for provider: claude-agent");
		expect(fake.sessions).toHaveLength(0);
	});
});

describe("claude-agent auth", () => {
	const auth = claudeAgentProvider().auth.apiKey!;
	const signal = new AbortController().signal;
	const ctx = (env: Record<string, string> = {}) => ({
		env: async (name: string) => env[name],
		fileExists: async () => false,
	});

	function interaction(answers: string[]) {
		const prompts: AuthPrompt[] = [];
		const events: AuthEvent[] = [];
		return {
			prompts,
			events,
			value: {
				signal,
				prompt: async (prompt: AuthPrompt) => {
					prompts.push(prompt);
					const answer = answers.shift();
					if (answer === undefined) throw new Error("unexpected prompt");
					return answer;
				},
				notify: (event: AuthEvent) => {
					events.push(event);
				},
			},
		};
	}

	it("resolves a stored key, the Claude Code login choice, and ANTHROPIC_API_KEY", async () => {
		await expect(
			auth.resolve({
				ctx: ctx({ ANTHROPIC_API_KEY: "sk-env" }),
				credential: { type: "api_key", key: "sk-stored" },
				signal,
			}),
		).resolves.toMatchObject({ auth: { apiKey: "sk-stored" } });
		await expect(
			auth.resolve({
				ctx: ctx({ ANTHROPIC_API_KEY: "sk-env" }),
				credential: { type: "api_key", env: CLAUDE_CODE_LOGIN_ENV },
				signal,
			}),
		).resolves.toEqual({ auth: { headers: {} }, env: CLAUDE_CODE_LOGIN_ENV, source: "Claude Code login" });
		await expect(auth.resolve({ ctx: ctx({ ANTHROPIC_API_KEY: "sk-env" }), signal })).resolves.toEqual({
			auth: { apiKey: "sk-env" },
			source: "ANTHROPIC_API_KEY",
		});
		await expect(auth.resolve({ ctx: ctx(), signal })).resolves.toBeUndefined();
	});

	it("logs in with an API key", async () => {
		const login = interaction(["api-key", "sk-entered"]);
		await expect(auth.login!(login.value)).resolves.toEqual({ type: "api_key", key: "sk-entered" });
		expect(login.prompts[0]).toMatchObject({ type: "select" });
		expect(vi.mocked(getClaudeCodeAccount)).not.toHaveBeenCalled();
	});

	it("records the Claude Code login choice after Claude Code reports a sign-in", async () => {
		vi.mocked(getClaudeCodeAccount).mockResolvedValueOnce({
			email: "dev@example.com",
			subscriptionType: "max",
			tokenSource: "claude.ai",
			apiProvider: "firstParty",
		});
		const login = interaction([CLAUDE_AGENT_CLAUDE_CODE_LOGIN]);
		await expect(auth.login!(login.value)).resolves.toEqual({ type: "api_key", env: CLAUDE_CODE_LOGIN_ENV });
		const info = login.events.find((event) => event.type === "info");
		expect(info).toMatchObject({ type: "info" });
		expect(info?.type === "info" ? info.message : "").toContain("dev@example.com, max");
		expect(info?.type === "info" ? info.message : "").toContain("without approval");
	});

	it("refuses the Claude Code login choice when Claude Code is signed out", async () => {
		vi.mocked(getClaudeCodeAccount).mockResolvedValueOnce({ tokenSource: "none", apiProvider: "firstParty" });
		const login = interaction([CLAUDE_AGENT_CLAUDE_CODE_LOGIN]);
		await expect(auth.login!(login.value)).rejects.toThrow("Claude Code is not signed in");
	});
});
