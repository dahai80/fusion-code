import { describe, expect, it } from "bun:test";
import { setIsInteractive } from "../../../bootstrap/state.js";
import { executePreToolHooks } from "../../../utils/hooks.js";
import type { AppState } from "../../../state/AppState.js";
import type { ToolUseContext } from "../../../Tool.js";

const AGENT_ID = "hook-failclosed-test-agent";

function makeContext(
	command: string,
): { context: ToolUseContext; appState: AppState } {
	const appState = {
		sessionHooks: new Map([
			[
				AGENT_ID,
				{
					hooks: {
						PreToolUse: [
							{
								matcher: "*",
								hooks: [{ hook: { type: "command", command } }],
							},
						],
					},
				},
			],
		]),
	} as unknown as AppState;
	const context = {
		getAppState: () => appState,
		agentId: AGENT_ID,
	} as unknown as ToolUseContext;
	return { context, appState };
}

type Yield = {
	blockingError?: { blockingError: string; command?: string };
	message?: { attachment?: { type?: string } };
};

async function collect(
	context: ToolUseContext,
): Promise<Yield[]> {
	const results: Yield[] = [];
	for await (const result of executePreToolHooks(
		"Write",
		"tool-use-1",
		{ file_path: "/tmp/x.ts" },
		context,
	)) {
		results.push(result as unknown as Yield);
	}
	return results;
}

describe("PreToolUse hook fail-closed policy", () => {
	it("denies the tool when a PreToolUse hook exits non-zero and non-2 (default fail-closed)", async () => {
		setIsInteractive(false);
		const { context } = makeContext("exit 1");
		const results = await collect(context);
		const blocking = results.find((r) => r.blockingError !== undefined);
		expect(blocking?.blockingError?.blockingError).toContain("exit 1");
		expect(blocking?.blockingError?.blockingError).toContain("fail-closed");
	});

	it("still blocks via exit code 2 (unchanged contract)", async () => {
		setIsInteractive(false);
		const { context } = makeContext("exit 2");
		const results = await collect(context);
		const blocking = results.find((r) => r.blockingError !== undefined);
		expect(blocking).toBeDefined();
	});

	it("emits non_blocking_error when fail-closed is disabled via settings", async () => {
		setIsInteractive(false);
		const { context } = makeContext("exit 1");
		const { setPreToolUseHookFailClosedOverride } = await import(
			"../../../utils/hooks/hooksConfigSnapshot.js"
		);
		setPreToolUseHookFailClosedOverride(false);
		try {
			const results = await collect(context);
			const blocking = results.find((r) => r.blockingError !== undefined);
			expect(blocking).toBeUndefined();
			const nonBlocking = results.find(
				(r) => r.message?.attachment?.type === "hook_non_blocking_error",
			);
			expect(nonBlocking).toBeDefined();
		} finally {
			setPreToolUseHookFailClosedOverride(undefined);
		}
	});

	it("denies the tool when a PreToolUse hook crashes to spawn (default fail-closed)", async () => {
		setIsInteractive(false);
		const { context } = makeContext("nonexistent-hook-binary-590");
		const results = await collect(context);
		const blocking = results.find((r) => r.blockingError !== undefined);
		expect(blocking?.blockingError?.blockingError).toContain("fail-closed");
	});
});
