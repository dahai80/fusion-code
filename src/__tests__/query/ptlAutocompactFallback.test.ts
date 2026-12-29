// External-build PTL fallback: REACTIVE_COMPACT is ant-only, so a real API
// prompt-too-long used to kill the turn with no recovery (query.ts yielded
// the error immediately). The fallback withholds the PTL error, forces one
// autocompact, and retries the turn. These tests pin the recovery and the
// no-recovery surface path.

import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { randomUUID } from "node:crypto";
import type { QueryDeps } from "../../query/deps.js";
import { query } from "../../query.js";
import type { ToolUseContext } from "../../Tool.js";
import type { AssistantMessage, Message } from "../../types/message.js";
import {
	createAssistantAPIErrorMessage,
	createSystemMessage,
	createUserMessage,
} from "../../utils/messages.js";
import { asSystemPrompt } from "../../utils/systemPromptType.js";

// Same env guard as apiErrorTerminal.test.ts: batched bun runs leak module
// mocks and MLX provider env — raise the blocking limit and force the
// provider back to cloud so query() reaches the PTL path.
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

// Batched bun runs leak contextWindowWarning.test.ts's module-scope
// tokens.js mock (constant 80000-token estimator) into this file — the
// blocking-limit preempt tests then see 80000 on BOTH sides of the compact
// and can never complete. Re-register a content-proportional estimator in
// beforeEach and restore in afterEach so these tests are deterministic
// under any leak (same pattern as contextWindowWarning.test.ts).
const mockTokens = () =>
	mock.module("../../utils/tokens.js", () => ({
		doesMostRecentAssistantMessageExceed200k: () => false,
		finalContextTokensFromLastResponse: () => 0,
		tokenCountWithEstimation: (messages: unknown[]) => {
			let chars = 0;
			for (const m of messages as Array<{
				message?: { content?: unknown };
				content?: unknown;
			}>) {
				const c = m?.message?.content ?? m?.content;
				chars +=
					typeof c === "string" ? c.length : JSON.stringify(c ?? "").length;
			}
			return Math.ceil(chars / 4);
		},
	}));

beforeEach(() => {
	process.env.FUSION_CODE_BLOCKING_LIMIT_OVERRIDE = "10000000";
	for (const k of MLX_PROVIDER_ENVS) delete process.env[k];
	mockTokens();
});

afterEach(() => {
	mock.restore();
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

function fakeToolUseContext(): ToolUseContext {
	return {
		options: {
			commands: [],
			debug: false,
			mainLoopModel: "test-model",
			tools: [],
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

function ptlError(): AssistantMessage {
	return createAssistantAPIErrorMessage({
		content: "Prompt is too long: 999999 tokens > 200000 token maximum",
	}) as unknown as AssistantMessage;
}

function okAssistant(): AssistantMessage {
	return {
		type: "assistant",
		message: {
			id: "assistant-ok",
			content: [{ type: "text", text: "task done" }],
		},
		stop_reason: "end_turn",
	} as unknown as AssistantMessage;
}

function fakeCompactionResult() {
	return {
		boundaryMarker: createSystemMessage("compact boundary", "info"),
		summaryMessages: [createUserMessage({ content: "summary of prior work" })],
		attachments: [],
		hookResults: [],
	};
}

function makeDeps(
	responses: AssistantMessage[],
	autocompact: QueryDeps["autocompact"],
): QueryDeps {
	let call = 0;
	return {
		callModel: async function* () {
			const response = responses[Math.min(call, responses.length - 1)];
			call += 1;
			yield response;
		} as unknown as QueryDeps["callModel"],
		microcompact: (async (messages: Message[]) => ({
			messages,
		})) as unknown as QueryDeps["microcompact"],
		autocompact,
		uuid: randomUUID,
	};
}

async function runQuery(
	deps: QueryDeps,
	inputContent = "do the task",
): Promise<{
	terminal: { reason: string } | undefined;
	yielded: unknown[];
}> {
	const gen = query({
		messages: [createUserMessage({ content: inputContent })],
		systemPrompt: asSystemPrompt(["you are a test"]),
		userContext: {},
		systemContext: {},
		canUseTool: async () => {
			throw new Error("no tools in this test");
		},
		toolUseContext: fakeToolUseContext(),
		querySource: "unittest",
		deps,
	});
	const yielded: Message[] = [];
	while (true) {
		const next = await gen.next();
		if (next.done) {
			return { terminal: next.value as { reason: string }, yielded };
		}
		yielded.push(next.value as Message);
	}
}

describe("query PTL forced-autocompact fallback (external builds)", () => {
	it("recovers: withholds PTL, forces compact, retries, completes", async () => {
		const autocompactCalls: unknown[] = [];
		const deps = makeDeps([ptlError(), okAssistant()], (async (
			_messages: Message[],
			_ctx: ToolUseContext,
			_params: unknown,
			_source: string,
			_tracking: unknown,
			_snip: number | undefined,
			force?: boolean,
		) => {
			autocompactCalls.push(force);
			return {
				wasCompacted: true,
				compactionResult: fakeCompactionResult(),
			};
		}) as unknown as QueryDeps["autocompact"]);

		const { terminal, yielded } = await runQuery(deps);

		expect(terminal?.reason).toBe("completed");
		expect(autocompactCalls.filter((c) => c === true).length).toBe(1);
		// The PTL error must be withheld — never surfaced to the consumer.
		const ptlSurfaced = yielded.some(
			(m) =>
				(m as AssistantMessage).type === "assistant" &&
				(m as AssistantMessage).isApiErrorMessage === true,
		);
		expect(ptlSurfaced).toBe(false);
	});

	it("surfaces PTL when forced compact fails", async () => {
		const deps = makeDeps([ptlError()], (async () => ({
			wasCompacted: false,
		})) as unknown as QueryDeps["autocompact"]);

		const { terminal, yielded } = await runQuery(deps);

		expect(terminal?.reason).toBe("prompt_too_long");
		const ptlSurfaced = yielded.some(
			(m) =>
				(m as AssistantMessage).type === "assistant" &&
				(m as AssistantMessage).isApiErrorMessage === true,
		);
		expect(ptlSurfaced).toBe(true);
	});

	it("does not spiral: second PTL after retry surfaces the error", async () => {
		const deps = makeDeps([ptlError()], (async () => ({
			wasCompacted: true,
			compactionResult: fakeCompactionResult(),
		})) as unknown as QueryDeps["autocompact"]);

		const { terminal, yielded } = await runQuery(deps);

		expect(terminal?.reason).toBe("prompt_too_long");
		const ptlSurfaced = yielded.some(
			(m) =>
				(m as AssistantMessage).type === "assistant" &&
				(m as AssistantMessage).isApiErrorMessage === true,
		);
		expect(ptlSurfaced).toBe(true);
	});

	it("blocking-limit preempt: forced compact recovers instead of dying", async () => {
		// Resumed over-limit sessions (restart after context exhaustion) are
		// killed by the estimation-based blocking-limit preempt BEFORE any API
		// call — the real-413 fallback never gets a chance. The preempt must
		// attempt the same forced compact. The mock models reality: the
		// standard pre-query autocompact skipped/failed (no compactionResult),
		// only the forced call succeeds.
		process.env.FUSION_CODE_BLOCKING_LIMIT_OVERRIDE = "1000";
		const autocompactCalls: unknown[] = [];
		const deps = makeDeps([okAssistant()], (async (
			_messages: Message[],
			_ctx: ToolUseContext,
			_params: unknown,
			_source: string,
			_tracking: unknown,
			_snip: number | undefined,
			force?: boolean,
		) => {
			autocompactCalls.push(force);
			if (!force) return { wasCompacted: false };
			return {
				wasCompacted: true,
				compactionResult: fakeCompactionResult(),
			};
		}) as unknown as QueryDeps["autocompact"]);

		// Input sized well above the 1000-token override so the preempt fires,
		// while the post-compact summary stays far below it for the retry.
		const bigInput = `implement feature ${"x".repeat(6000)}`;
		const { terminal, yielded } = await runQuery(deps, bigInput);

		expect(terminal?.reason).toBe("completed");
		expect(autocompactCalls.filter((c) => c === true).length).toBe(1);
		const ptlSurfaced = yielded.some(
			(m) =>
				(m as AssistantMessage).type === "assistant" &&
				(m as AssistantMessage).isApiErrorMessage === true,
		);
		expect(ptlSurfaced).toBe(false);
	});

	it("blocking-limit preempt: surfaces error when forced compact fails", async () => {
		process.env.FUSION_CODE_BLOCKING_LIMIT_OVERRIDE = "1000";
		const deps = makeDeps([okAssistant()], (async () => ({
			wasCompacted: false,
		})) as unknown as QueryDeps["autocompact"]);

		const bigInput = `implement feature ${"x".repeat(6000)}`;
		const { terminal, yielded } = await runQuery(deps, bigInput);

		expect(terminal?.reason).toBe("blocking_limit");
		const ptlSurfaced = yielded.some(
			(m) =>
				(m as AssistantMessage).type === "assistant" &&
				(m as AssistantMessage).isApiErrorMessage === true,
		);
		expect(ptlSurfaced).toBe(true);
	});
});
