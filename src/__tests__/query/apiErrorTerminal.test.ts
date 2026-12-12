import { describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import type { QueryDeps } from "../../query/deps.js";
import { query } from "../../query.js";
import type { AssistantMessage, Message } from "../../types/message.js";
import {
	createAssistantAPIErrorMessage,
	createUserMessage,
} from "../../utils/messages.js";
import type { ToolUseContext } from "../../Tool.js";
import { asSystemPrompt } from "../../utils/systemPromptType.js";

function fakeToolUseContext(): ToolUseContext {
	return {
		options: {
			commands: [],
			debug: false,
			mainLoopModel: "test-model",
			tools: [],
			verbose: false,
			thinkingConfig: { type: "disabled" } as ToolUseContext["options"]["thinkingConfig"],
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

function fakeDeps(response: AssistantMessage): QueryDeps {
	return {
		callModel: (async function* () {
			yield response;
		}) as unknown as QueryDeps["callModel"],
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

describe("query terminal classification for API-error turns", () => {
	it("classifies a turn that ends on an API error as api_error, not completed", async () => {
		const errorMessage = createAssistantAPIErrorMessage({
			content: "rate limit exceeded",
		});
		const gen = query({
			messages: [createUserMessage({ content: "do the task" })],
			systemPrompt: asSystemPrompt(["you are a test"]),
			userContext: {},
			systemContext: {},
			canUseTool: async () => {
				throw new Error("no tools in this test");
			},
			toolUseContext: fakeToolUseContext(),
			querySource: "unittest",
			deps: fakeDeps(errorMessage),
		});

		let terminal: { reason: string } | undefined;
		while (true) {
			const next = await gen.next();
			if (next.done) {
				terminal = next.value as { reason: string };
				break;
			}
		}

		expect(terminal?.reason).toBe("api_error");
	});
});
