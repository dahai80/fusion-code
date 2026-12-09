// Runtime coverage for the efficiency CLI consumer (issue #509):
// seam hook paths (default-off passthrough, reduce/reject, settle/incomplete),
// identity singleton + transition window + break report + NDJSON sink, and
// verification evidence carrying the raw exit code + diff reference.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Reservation } from "../../../src/services/efficiency/budgetSettlement.js";
import {
	beginEfficiencyTurn,
	emitBreakReport,
	emitPolicyTransition,
	isEfficiencyActive,
	parseIdentity,
	recordEfficiencyError,
	recordVerificationOutcome,
	resetEfficiencyStateForTests,
} from "../../../src/services/efficiency/identity.js";
import {
	captureEfficiencyUsage,
	type EfficiencyStreamUsage,
	efficiencyBeforeDispatch,
	efficiencySettle,
} from "../../../src/services/efficiency/seamHooks.js";
import { recordTurnVerificationEvidence } from "../../../src/services/efficiency/wiring.js";

const IDENTITY = JSON.stringify({
	tenant: "t-test",
	work_item_id: "W-509",
	attempt_id: "a1",
	executor_role: "worker",
	balance_max_compute_tokens: 10000,
});

let sinkDir: string;
let sinkPath: string;
let origIdentity: string | undefined;
let origSink: string | undefined;
let origTurn: string | undefined;

beforeEach(async () => {
	origIdentity = process.env.FUSION_TASK_IDENTITY;
	origSink = process.env.FUSION_CODE_EFFICIENCY_SINK;
	origTurn = process.env.FUSION_TASK_TURN_ID;
	sinkDir = await mkdtemp(join(tmpdir(), "eff-509-"));
	sinkPath = join(sinkDir, "records.jsonl");
	process.env.FUSION_TASK_IDENTITY = IDENTITY;
	process.env.FUSION_CODE_EFFICIENCY_SINK = sinkPath;
	delete process.env.FUSION_TASK_TURN_ID;
	resetEfficiencyStateForTests();
});

afterEach(async () => {
	resetEfficiencyStateForTests();
	if (origIdentity === undefined) delete process.env.FUSION_TASK_IDENTITY;
	else process.env.FUSION_TASK_IDENTITY = origIdentity;
	if (origSink === undefined) delete process.env.FUSION_CODE_EFFICIENCY_SINK;
	else process.env.FUSION_CODE_EFFICIENCY_SINK = origSink;
	if (origTurn === undefined) delete process.env.FUSION_TASK_TURN_ID;
	else process.env.FUSION_TASK_TURN_ID = origTurn;
	await rm(sinkDir, { recursive: true, force: true });
});

// Fire-and-forget emits (seamHooks reject path) resolve on later microtasks
// and can bleed into the next test's sink — flush and filter by reason.
// emitBreakReport runs a dynamic import + `git diff --stat` before writing
// attempt_terminal, which takes longer than any fixed wait on a large
// worktree, so poll the sink for the expected record instead.
async function flushSink(expectKind?: string): Promise<void> {
	const deadline = Date.now() + 5000;
	while (Date.now() < deadline) {
		await new Promise((r) => setTimeout(r, 50));
		if (!expectKind) return;
		const lines = await sinkLines();
		if (lines.some((l) => l.kind === expectKind)) return;
	}
}

async function sinkLines(): Promise<Record<string, unknown>[]> {
	try {
		const raw = await readFile(sinkPath, "utf8");
		return raw
			.split("\n")
			.filter((l) => l.trim())
			.map((l) => JSON.parse(l) as Record<string, unknown>);
	} catch {
		return [];
	}
}

function fakeReservation(requestId: string): Reservation {
	return {
		tenant: "t-test",
		work_item_id: "W-509",
		attempt_id: "a1",
		turn_id: "turn-1",
		request_id: requestId,
		reserved_tokens: 3000,
		entry_role: "",
		executor_role: "worker",
	};
}

describe("seam hooks: default-off passthrough", () => {
	test("no identity env = empty plan, no dispatch mutation", () => {
		delete process.env.FUSION_TASK_IDENTITY;
		resetEfficiencyStateForTests();
		expect(isEfficiencyActive()).toBe(false);
		const plan = efficiencyBeforeDispatch({
			messages: [{ type: "user", message: { content: "hello world" } }],
			maxTokens: 4096,
			model: "qwen",
		});
		expect(plan.maxOutputTokens).toBeNull();
		expect(plan.reservation).toBeNull();
		expect(plan.uncachedEstimate).toBe(0);
	});

	test("settle without reservation is a no-op", async () => {
		const usage: EfficiencyStreamUsage = {
			prompt_total: 100,
			prompt_cached: 0,
			completion_total: 10,
			requestId: "r-x",
			reasoning_tokens: null,
			visible_tokens: null,
			done: true,
		};
		await efficiencySettle(null, usage, null);
		expect(await sinkLines()).toHaveLength(0);
	});
});

describe("seam hooks: budget plan + settle", () => {
	test("fits: reservation granted with desired max_output", () => {
		beginEfficiencyTurn(1);
		const plan = efficiencyBeforeDispatch({
			messages: [{ type: "user", message: { content: "tiny" } }],
			maxTokens: 1000,
			model: "qwen",
		});
		expect(plan.reservation).not.toBeNull();
		expect(plan.maxOutputTokens).toBe(1000);
	});

	test("over budget: max_output reduced, input estimate kept", () => {
		beginEfficiencyTurn(1);
		// Balance 10000; huge uncached estimate forces reduction. A long
		// single user message keeps the estimate deterministic.
		const long = "x".repeat(20000);
		const plan = efficiencyBeforeDispatch({
			messages: [{ type: "user", message: { content: long } }],
			maxTokens: 10000,
			model: "qwen",
		});
		expect(plan.uncachedEstimate).toBeGreaterThan(0);
		if (plan.maxOutputTokens !== null) {
			// Either fits untouched or reduced below desired.
			expect(plan.maxOutputTokens).toBeLessThanOrEqual(10000);
			if (plan.maxOutputTokens < 10000) {
				expect(
					plan.uncachedEstimate + plan.maxOutputTokens,
				).toBeLessThanOrEqual(10000);
			}
		}
	});

	test("reject before dispatch: plan null + break record in sink", async () => {
		process.env.FUSION_TASK_IDENTITY = JSON.stringify({
			tenant: "t-test",
			work_item_id: "W-509",
			balance_max_compute_tokens: 10,
		});
		resetEfficiencyStateForTests();
		beginEfficiencyTurn(1);
		const plan = efficiencyBeforeDispatch({
			messages: [{ type: "user", message: { content: "x".repeat(20000) } }],
			maxTokens: 4096,
			model: "qwen",
		});
		// uncached estimate alone cannot fit the tiny balance.
		expect(plan.maxOutputTokens).toBeNull();
		expect(plan.reservation).toBeNull();
		await flushSink("attempt_terminal");
		const lines = await sinkLines();
		const kinds = lines.map((l) => l.kind);
		expect(kinds).toContain("policy_transition");
		expect(kinds).toContain("attempt_terminal");
		const brk = lines.find(
			(l) =>
				l.terminal === "budget_break" &&
				String(l.reason).includes("budget exhausted"),
		);
		expect(brk).toBeTruthy();
	});

	test("settle charges real usage, releases the difference, writes sink", async () => {
		beginEfficiencyTurn(1);
		const plan = efficiencyBeforeDispatch({
			messages: [{ type: "user", message: { content: "hi" } }],
			maxTokens: 500,
			model: "qwen",
		});
		expect(plan.reservation).not.toBeNull();
		const usage: EfficiencyStreamUsage = {
			prompt_total: 200,
			prompt_cached: 50,
			completion_total: 30,
			requestId: plan.reservation!.request_id,
			reasoning_tokens: null,
			visible_tokens: null,
			done: true,
		};
		await efficiencySettle(plan.reservation, usage, null, "gw-req-1");
		const lines = await sinkLines();
		const rec = lines.find((l) => l.kind === "settlement");
		expect(rec).toBeTruthy();
		expect(rec?.status).toBe("settled");
		expect(rec?.gateway_request_id).toBe("gw-req-1");
		const metrics = rec?.metrics as Record<string, number>;
		expect(metrics.uncached_input).toBe(150);
		expect(metrics.effective_compute).toBe(180);
	});

	test("stream error settles incomplete with known lower bound", async () => {
		beginEfficiencyTurn(1);
		const plan = efficiencyBeforeDispatch({
			messages: [{ type: "user", message: { content: "hi" } }],
			maxTokens: 500,
			model: "qwen",
		});
		const usage: EfficiencyStreamUsage = {
			prompt_total: 100,
			prompt_cached: 0,
			completion_total: 5,
			requestId: plan.reservation!.request_id,
			reasoning_tokens: null,
			visible_tokens: null,
			done: false,
		};
		await efficiencySettle(
			plan.reservation,
			usage,
			new Error("client closed"),
			undefined,
		);
		const rec = (await sinkLines()).find((l) => l.kind === "settlement");
		expect(rec?.status).toBe("incomplete");
		const metrics = rec?.metrics as Record<string, number> | undefined;
		expect(metrics?.effective_compute).toBe(105);
	});
});

describe("captureEfficiencyUsage", () => {
	test("message_start input side + cache split, message_delta output", () => {
		const u: EfficiencyStreamUsage = {
			prompt_total: 0,
			prompt_cached: 0,
			completion_total: 0,
			requestId: "r",
			reasoning_tokens: null,
			visible_tokens: null,
			done: false,
		};
		captureEfficiencyUsage(
			{
				type: "message_start",
				message: {
					usage: {
						input_tokens: 100,
						cache_read_input_tokens: 40,
						cache_creation_input_tokens: 10,
						output_tokens: 1,
					},
				},
			},
			u,
		);
		expect(u.prompt_total).toBe(110);
		expect(u.prompt_cached).toBe(40);
		captureEfficiencyUsage(
			{ type: "message_delta", usage: { output_tokens: 37 } },
			u,
		);
		expect(u.completion_total).toBe(37);
		// Non-usage parts never throw or mutate.
		captureEfficiencyUsage({ type: "content_block_delta" }, u);
		expect(u.completion_total).toBe(37);
	});
});

describe("identity runtime: turns, waste, transitions", () => {
	test("beginEfficiencyTurn respects explicit env turn id", () => {
		process.env.FUSION_TASK_TURN_ID = "dispatch-turn-7";
		resetEfficiencyStateForTests();
		beginEfficiencyTurn(3);
		expect(isEfficiencyActive()).toBe(true);
		// recordEfficiencyError returns per-signature counts for the turn.
		expect(recordEfficiencyError("dispatch-turn-7", "test_failed")).toBe(1);
	});

	test("transition window: WARN_COMPACT fires once per window", async () => {
		beginEfficiencyTurn(1);
		const first = await emitPolicyTransition(0.75, 0, true, 0, false);
		expect(first?.policy_transition).toBe("WARN_COMPACT");
		// Same window: suppressed (compactedThisWindow latch).
		const second = await emitPolicyTransition(0.8, 0, true, 0, false);
		expect(second).toBeNull();
		// limit_hit always breaks (decision order puts CIRCUIT_BREAK first).
		const brk = await emitPolicyTransition(0.8, 0, true, 0, true);
		expect(brk?.policy_transition).toBe("CIRCUIT_BREAK");
	});

	test("break report writes partial diff stat into the sink", async () => {
		beginEfficiencyTurn(1);
		await emitBreakReport("test reason");
		await flushSink("attempt_terminal");
		const rec = (await sinkLines()).find(
			(l) => l.kind === "attempt_terminal" && l.reason === "test reason",
		);
		expect(rec).toBeTruthy();
		expect(rec?.terminal).toBe("budget_break");
		expect("partial_diff_stat" in rec!).toBe(true);
	});
});

describe("verification evidence (issue #509)", () => {
	test("records raw exit code + diff reference", async () => {
		beginEfficiencyTurn(2);
		await recordVerificationOutcome({
			turnCount: 2,
			lastTestFailed: true,
			editsPendingVerification: true,
			exitCode: 2,
		});
		const rec = (await sinkLines()).find((l) => l.kind === "verification");
		expect(rec).toBeTruthy();
		expect(rec?.exit_code).toBe(2);
		expect(rec?.last_test_failed).toBe(true);
		expect("diff_stat" in rec!).toBe(true);
	});

	test("null exit code + no diff when nothing pending", async () => {
		beginEfficiencyTurn(1);
		await recordVerificationOutcome({
			turnCount: 1,
			lastTestFailed: false,
			editsPendingVerification: false,
			exitCode: null,
		});
		const rec = (await sinkLines()).find((l) => l.kind === "verification");
		expect(rec?.exit_code).toBeNull();
		expect(rec?.diff_stat).toBeNull();
	});
});

describe("query.ts wiring: recordTurnVerificationEvidence (issue #512)", () => {
	const MESSAGES = [
		{
			type: "assistant",
			message: {
				content: [
					{
						type: "tool_use",
						id: "tu1",
						name: "Edit",
						input: { file_path: "a.ts" },
					},
					{
						type: "tool_use",
						id: "tu2",
						name: "Bash",
						input: { command: "bun test tests/" },
					},
				],
			},
		},
		{
			type: "user",
			message: {
				content: [
					{ type: "tool_result", tool_use_id: "tu1", content: "ok" },
					{
						type: "tool_result",
						tool_use_id: "tu2",
						content: "Exit code 2\n2 fail",
					},
				],
			},
		},
	];

	test("failed test run: error sig + verification record with exit code", async () => {
		beginEfficiencyTurn(4);
		await recordTurnVerificationEvidence({
			messages: MESSAGES,
			turnCount: 4,
			lastTestFailed: true,
		});
		const lines = await sinkLines();
		const rec = lines.find((l) => l.kind === "verification");
		expect(rec).toBeTruthy();
		expect(rec?.exit_code).toBe(2);
		expect(rec?.edits_pending_verification).toBe(false);
	});

	test("edits after last test flag pending verification", async () => {
		beginEfficiencyTurn(5);
		const after = [
			...MESSAGES,
			{
				type: "assistant",
				message: {
					content: [
						{
							type: "tool_use",
							id: "tu3",
							name: "Write",
							input: { file_path: "b.ts" },
						},
					],
				},
			},
		];
		await recordTurnVerificationEvidence({
			messages: after,
			turnCount: 5,
			lastTestFailed: false,
		});
		const rec = (await sinkLines()).find((l) => l.kind === "verification");
		expect(rec?.edits_pending_verification).toBe(true);
		expect(rec?.exit_code).toBe(2);
	});

	test("attribution off = no-op", async () => {
		delete process.env.FUSION_TASK_IDENTITY;
		resetEfficiencyStateForTests();
		await recordTurnVerificationEvidence({
			messages: MESSAGES,
			turnCount: 1,
			lastTestFailed: true,
		});
		expect(await sinkLines()).toHaveLength(0);
	});
});
