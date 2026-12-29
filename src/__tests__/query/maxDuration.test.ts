import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { z } from "zod/v4";
import type { QueryDeps } from "../../query/deps.js";
import { query } from "../../query.js";
import type { Tool, ToolUseContext } from "../../Tool.js";
import type { AssistantMessage, Message } from "../../types/message.js";
import { createUserMessage } from "../../utils/messages.js";
import { asSystemPrompt } from "../../utils/systemPromptType.js";

// Batched bun runs leak a module-scope tokens.js mock (80000-token
// estimator, contextWindowWarning.test.ts) plus MLX provider env into this
// file — query() then preempts via the blocking limit / MLX pre-flight
// before the tool or deadline path runs. Same guard as
// unverifiedTerminal.test.ts: raise the blocking limit and force the
// provider back to cloud for the duration of each test.
const MLX_PROVIDER_ENVS = [
	"FUSION_MLX_ENABLED",
	"FUSION_GATEWAY_ENABLED",
	"FUSION_MLX_AUTO",
	"FUSION_MLX_BASE_URL",
	"FUSION_GATEWAY_URL",
] as const;
const prevBlocking = process.env.FUSION_CODE_BLOCKING_LIMIT_OVERRIDE;
const prevProvider = Object.fromEntries(
	MLX_PROVIDER_ENVS.map((k) => [k, process.env[k]]),
);

beforeEach(() => {
	process.env.FUSION_CODE_BLOCKING_LIMIT_OVERRIDE = "10000000";
	for (const k of MLX_PROVIDER_ENVS) delete process.env[k];
});

afterEach(() => {
	if (prevBlocking === undefined) {
		delete process.env.FUSION_CODE_BLOCKING_LIMIT_OVERRIDE;
	} else {
		process.env.FUSION_CODE_BLOCKING_LIMIT_OVERRIDE = prevBlocking;
	}
	for (const k of MLX_PROVIDER_ENVS) {
		const v = prevProvider[k];
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
});

function assistantWithToolUse(toolUseId: string): AssistantMessage {
	return {
		type: "assistant",
		uuid: randomUUID(),
		timestamp: new Date().toISOString(),
		message: {
			id: randomUUID(),
			type: "message",
			role: "assistant",
			model: "test-model",
			content: [
				{
					type: "tool_use",
					id: toolUseId,
					name: "HangingTool",
					input: {},
				},
			],
			stop_reason: "tool_use",
			usage: { input_tokens: 1, output_tokens: 1 },
		},
	} as unknown as AssistantMessage;
}

function fakeDeps(assistantMessage: AssistantMessage): QueryDeps {
	return {
		callModel: async function* () {
			yield assistantMessage;
		} as unknown as QueryDeps["callModel"],
		microcompact: (async (messages: Message[]) => ({
			messages,
		})) as unknown as QueryDeps["microcompact"],
		autocompact: (async () => ({
			compactionResult: undefined,
			consecutiveFailures: 0,
		})) as unknown as QueryDeps["autocompact"],
		uuid: randomUUID,
	};
}

function fakeToolUseContext(
	tool: Tool,
	abortController: AbortController,
): ToolUseContext {
	return {
		options: {
			commands: [],
			debug: false,
			mainLoopModel: "test-model",
			tools: [tool],
			verbose: false,
			thinkingConfig: {
				type: "disabled",
			} as ToolUseContext["options"]["thinkingConfig"],
			mcpClients: [],
			mcpResources: {},
			isNonInteractiveSession: true,
			agentDefinitions: {
				activeAgents: [],
				allowedAgentTypes: [],
			} as ToolUseContext["options"]["agentDefinitions"],
		},
		abortController,
		messages: [],
		setInProgressToolUseIDs: () => {},
		setResponseLength: () => {},
		updateFileHistoryState: () => {},
		updateAttributionState: () => {},
		readFileState: {
			has: () => false,
			get: () => undefined,
			set: () => {},
			delete: () => {},
		} as unknown as ToolUseContext["readFileState"],
		getAppState: () =>
			({
				toolPermissionContext: {},
				mcp: { tools: [], clients: [] },
				fastMode: false,
				effortValue: undefined,
				advisorModel: undefined,
			}) as unknown as ReturnType<ToolUseContext["getAppState"]>,
		setAppState: () => {},
	};
}

describe("query max-duration deadline", () => {
	it("interrupts a hanging tool and terminates as max_duration", async () => {
		const abortController = new AbortController();
		const toolUseId = randomUUID();
		let toolStarted = false;
		let toolSawDeadline = false;
		const hangingTool = {
			name: "HangingTool",
			inputSchema: z.object({}),
			isConcurrencySafe: () => false,
			call: async (_input: unknown, context: ToolUseContext) => {
				toolStarted = true;
				await new Promise<void>((resolve) => {
					context.abortController.signal.addEventListener(
						"abort",
						() => {
							toolSawDeadline = true;
							resolve();
						},
						{ once: true },
					);
				});
				return { data: "tool interrupted" };
			},
		} as unknown as Tool;
		const deps = fakeDeps(assistantWithToolUse(toolUseId));
		const gen = query({
			messages: [createUserMessage({ content: "run the hanging tool" })],
			systemPrompt: asSystemPrompt(["you are a test"]),
			userContext: {},
			systemContext: {},
			canUseTool: async () => ({ behavior: "allow", updatedInput: {} }),
			toolUseContext: fakeToolUseContext(hangingTool, abortController),
			querySource: "unittest",
			maxDurationMs: 1000,
			deps,
		});
		const messages = [];
		let terminal: { reason: string } | undefined;
		while (true) {
			const next = await gen.next();
			if (next.done) {
				terminal = next.value as { reason: string };
				break;
			}
			messages.push(next.value);
		}

		expect(toolStarted).toBe(true);
		expect(toolSawDeadline).toBe(true);
		expect(abortController.signal.aborted).toBe(true);
		expect(
			messages.some(
				(message) =>
					message.type === "attachment" &&
					message.attachment.type === "max_duration_reached",
			),
		).toBe(true);
		expect(terminal?.reason).toBe("max_duration");
	});

	it("classifies a mid-stream deadline abort throw as max_duration", async () => {
		const abortController = new AbortController();
		const _toolUseId = randomUUID();
		const deps: QueryDeps = {
			callModel: async function* () {
				await new Promise<void>((resolve) => {
					abortController.signal.addEventListener("abort", () => resolve(), {
						once: true,
					});
				});
				const abortError = new Error("The operation was aborted");
				abortError.name = "APIUserAbortError";
				throw abortError;
			} as unknown as QueryDeps["callModel"],
			microcompact: (async (messages: Message[]) => ({
				messages,
			})) as unknown as QueryDeps["microcompact"],
			autocompact: (async () => ({
				compactionResult: undefined,
				consecutiveFailures: 0,
			})) as unknown as QueryDeps["autocompact"],
			uuid: randomUUID,
		};
		const gen = query({
			messages: [createUserMessage({ content: "stream then abort" })],
			systemPrompt: asSystemPrompt(["you are a test"]),
			userContext: {},
			systemContext: {},
			canUseTool: async () => ({ behavior: "allow", updatedInput: {} }),
			toolUseContext: fakeToolUseContext({} as Tool, abortController),
			querySource: "unittest",
			maxDurationMs: 50,
			deps,
		});
		const messages = [];
		let terminal: { reason: string } | undefined;
		while (true) {
			const next = await gen.next();
			if (next.done) {
				terminal = next.value as { reason: string };
				break;
			}
			messages.push(next.value);
		}

		expect(
			messages.some(
				(message) =>
					message.type === "attachment" &&
					message.attachment.type === "max_duration_reached",
			),
		).toBe(true);
		expect(terminal?.reason).toBe("max_duration");
	});

	it("clears the deadline when the query completes before the limit", async () => {
		const abortController = new AbortController();
		const toolUseId = randomUUID();
		const gen = query({
			messages: [createUserMessage({ content: "finish without tools" })],
			systemPrompt: asSystemPrompt(["you are a test"]),
			userContext: {},
			systemContext: {},
			canUseTool: async () => ({ behavior: "allow", updatedInput: {} }),
			toolUseContext: fakeToolUseContext({} as Tool, abortController),
			querySource: "unittest",
			maxDurationMs: 20,
			deps: fakeDeps(assistantWithToolUse(toolUseId)),
		});

		await gen.return({ reason: "completed" });
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(abortController.signal.aborted).toBe(false);
	});

	it("keeps a user tool abort distinct from the deadline", async () => {
		const abortController = new AbortController();
		const toolUseId = randomUUID();
		const userInterruptedTool = {
			name: "HangingTool",
			inputSchema: z.object({}),
			isConcurrencySafe: () => false,
			call: async (_input: unknown, _context: ToolUseContext) => {
				abortController.abort();
				await Promise.resolve();
				return { data: "tool interrupted" };
			},
		} as unknown as Tool;
		const gen = query({
			messages: [createUserMessage({ content: "run the interrupted tool" })],
			systemPrompt: asSystemPrompt(["you are a test"]),
			userContext: {},
			systemContext: {},
			canUseTool: async () => ({ behavior: "allow", updatedInput: {} }),
			toolUseContext: fakeToolUseContext(userInterruptedTool, abortController),
			querySource: "unittest",
			maxDurationMs: 1000,
			deps: fakeDeps(assistantWithToolUse(toolUseId)),
		});
		const messages = [];
		let terminal: { reason: string } | undefined;
		while (true) {
			const next = await gen.next();
			if (next.done) {
				terminal = next.value as { reason: string };
				break;
			}
			messages.push(next.value);
		}

		expect(terminal?.reason).toBe("aborted_tools");
		expect(
			messages.some(
				(message) =>
					message.type === "attachment" &&
					message.attachment.type === "max_duration_reached",
			),
		).toBe(false);
		await new Promise((resolve) => setTimeout(resolve, 1010));
		expect(messages).toHaveLength(messages.length);
	});
});
