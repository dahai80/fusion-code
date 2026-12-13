import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import type { QueryDeps } from "../../query/deps.js";
import { query } from "../../query.js";
import type { ToolUseContext } from "../../Tool.js";
import type { AssistantMessage, Message } from "../../types/message.js";
import { createUserMessage } from "../../utils/messages.js";
import { asSystemPrompt } from "../../utils/systemPromptType.js";

function fakeToolUseContext(toolNames: string[]): ToolUseContext {
	return {
		options: {
			commands: [],
			debug: false,
			mainLoopModel: "test-model",
			tools: toolNames.map((name) => ({
				name,
				inputSchema: { safeParse: () => ({ success: false }) },
				isConcurrencySafe: () => false,
				call: async () => {
					throw new Error("fake tool disabled in test");
				},
			})) as unknown as ToolUseContext["options"]["tools"],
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
		abortController: new AbortController(),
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

function assistantWithEditToolUse(): AssistantMessage {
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
					id: randomUUID(),
					name: "Edit",
					input: { file_path: "/tmp/x.ts", old_string: "a", new_string: "b" },
				},
			],
			stop_reason: "tool_use",
			usage: { input_tokens: 1, output_tokens: 1 },
		},
	} as unknown as AssistantMessage;
}

function assistantWithText(text: string): AssistantMessage {
	return {
		type: "assistant",
		uuid: randomUUID(),
		timestamp: new Date().toISOString(),
		message: {
			id: randomUUID(),
			type: "message",
			role: "assistant",
			model: "test-model",
			content: [{ type: "text", text }],
			stop_reason: "end_turn",
			usage: { input_tokens: 1, output_tokens: 1 },
		},
	} as unknown as AssistantMessage;
}

describe("query terminal classification for unverified completions", () => {
	// contextWindowWarning.test.ts mock.module's utils/tokens.js globally
	// (bun:test mock cache spans files), inflating token counts. Raise the
	// blocking limit so query() is not preempted with blocking_limit.
	const prevBlocking = process.env.FUSION_CODE_BLOCKING_LIMIT_OVERRIDE;
	const prevMlxEnabled = process.env.FUSION_MLX_ENABLED;
	beforeEach(() => {
		process.env.FUSION_CODE_BLOCKING_LIMIT_OVERRIDE = "10000000";
	});
	afterEach(() => {
		if (prevBlocking === undefined) {
			delete process.env.FUSION_CODE_BLOCKING_LIMIT_OVERRIDE;
		} else {
			process.env.FUSION_CODE_BLOCKING_LIMIT_OVERRIDE = prevBlocking;
		}
		// tests set FUSION_MLX_ENABLED=1 to force the isLocalMlx path — restore
		// it or the leaked env flips getAPIProvider() for later files.
		if (prevMlxEnabled === undefined) {
			delete process.env.FUSION_MLX_ENABLED;
		} else {
			process.env.FUSION_MLX_ENABLED = prevMlxEnabled;
		}
	});

	it("classifies a completion claim after an exhausted verification nudge as unverified", async () => {
		process.env.FUSION_MLX_ENABLED = "1";
		const scripted = [
			assistantWithEditToolUse(),
			assistantWithText("I have successfully added the feature."),
			assistantWithText("I have successfully added the feature."),
		];
		let call = 0;
		const deps: QueryDeps = {
			callModel: async function* () {
				yield scripted[Math.min(call, scripted.length - 1)];
				call += 1;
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
			messages: [createUserMessage({ content: "add the feature" })],
			systemPrompt: asSystemPrompt(["you are a test"]),
			userContext: {},
			systemContext: {},
			canUseTool: async () => {
				throw new Error("tool execution disabled in this test");
			},
			toolUseContext: fakeToolUseContext(["Bash", "Edit"]),
			querySource: "unittest",
			deps,
		});

		let terminal: { reason: string } | undefined;
		while (true) {
			const next = await gen.next();
			if (next.done) {
				terminal = next.value as { reason: string };
				break;
			}
		}

		expect(terminal?.reason).toBe("unverified");
	});

	it("keeps reason completed when no edits happened after the last test run", async () => {
		process.env.FUSION_MLX_ENABLED = "1";
		const scripted = [assistantWithText("All done, nothing to verify.")];
		const deps: QueryDeps = {
			callModel: async function* () {
				yield scripted[0];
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
			messages: [createUserMessage({ content: "report status" })],
			systemPrompt: asSystemPrompt(["you are a test"]),
			userContext: {},
			systemContext: {},
			canUseTool: async () => {
				throw new Error("tool execution disabled in this test");
			},
			toolUseContext: fakeToolUseContext(["Bash", "Edit"]),
			querySource: "unittest",
			deps,
		});

		let terminal: { reason: string } | undefined;
		while (true) {
			const next = await gen.next();
			if (next.done) {
				terminal = next.value as { reason: string };
				break;
			}
		}

		expect(terminal?.reason).toBe("completed");
	});
});
