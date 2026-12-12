// RFC-012 stage 0 + 1b contract tests for the fusion-code CLI consumer
// (issue #506). Mirrors the harness test surface: metric math, idempotent
// settlement, shared-balance reservation, waste attribution, record-only
// policy transitions, and the shared versioned fixture verification.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	BalanceExceeded,
	projectToSettlements,
	proposePolicyTransition,
	TaskBudgetLedger,
	TurnWasteTracker,
} from "../../../src/services/efficiency/budgetSettlement.js";
import {
	computeUsageMetrics,
	EfficiencyContractError,
	loadEfficiencyFixture,
	migrateBudgetName,
	SettlementLedger,
} from "../../../src/services/efficiency/contract.js";
import {
	parseIdentity,
	settlementKeyMissingFields,
} from "../../../src/services/efficiency/identity.js";

describe("computeUsageMetrics", () => {
	test("explicit reasoning tokens split the completion", () => {
		const m = computeUsageMetrics(10000, 8000, 500, 300);
		expect(m.uncached_input).toBe(2000);
		expect(m.reasoning).toBe(300);
		expect(m.visible_output).toBe(200);
		expect(m.effective_compute).toBe(2500);
		expect(m.ledger_volume).toBe(10500);
	});

	test("visible tokens imply reasoning = completion - visible", () => {
		const m = computeUsageMetrics(1000, 0, 500, null, 400);
		expect(m.reasoning).toBe(100);
		expect(m.visible_output).toBe(400);
		expect(m.effective_compute).toBe(1500);
	});

	test("bundled completion reads reasoning = 0", () => {
		const m = computeUsageMetrics(1000, 0, 500);
		expect(m.reasoning).toBe(0);
		expect(m.visible_output).toBe(500);
	});

	test("tool input is never added twice", () => {
		// Tool input is a prompt subset: metrics only ever derive from the
		// provider usage report.
		const m = computeUsageMetrics(100, 0, 10);
		expect(m.effective_compute).toBe(110);
	});

	test("invalid cache report throws", () => {
		expect(() => computeUsageMetrics(100, 200, 10)).toThrow(
			EfficiencyContractError,
		);
		expect(() => computeUsageMetrics(100, -1, 10)).toThrow(
			EfficiencyContractError,
		);
	});

	test("reasoning out of range throws", () => {
		expect(() => computeUsageMetrics(100, 0, 10, 11)).toThrow(
			EfficiencyContractError,
		);
	});
});

describe("migrateBudgetName", () => {
	test("legacy key migrates and is removed", () => {
		const out = migrateBudgetName({ max_uncached_tokens: 500 });
		expect(out["max_compute_tokens"]).toBe(500);
		expect("max_uncached_tokens" in out).toBe(false);
	});

	test("existing new key wins, legacy dropped", () => {
		const out = migrateBudgetName({
			max_uncached_tokens: 500,
			max_compute_tokens: 900,
		});
		expect(out["max_compute_tokens"]).toBe(900);
		expect("max_uncached_tokens" in out).toBe(false);
	});
});

describe("SettlementLedger", () => {
	test("replaying the same delivery never double-counts", () => {
		const ledger = new SettlementLedger();
		const rec = {
			tenant: "t-a",
			work_item_id: "T-1",
			attempt_id: "a1",
			turn_id: "t1",
			request_id: "r1",
			usage: { prompt_total: 1000, prompt_cached: 200, completion_total: 100 },
		};
		const first = ledger.settle(rec);
		const replay = ledger.settle({ ...rec });
		expect(first).not.toBeNull();
		expect(replay).toBe(first);
		expect(ledger.replays).toBe(1);
		expect(ledger.settlements()).toHaveLength(1);
	});

	test("failed request bills its compute; new request_id = new settlement", () => {
		const ledger = new SettlementLedger();
		ledger.settle({
			tenant: "t-a",
			work_item_id: "T-1",
			request_id: "r1",
			status: "failed",
			usage: { prompt_total: 2000, prompt_cached: 0, completion_total: 0 },
		});
		ledger.settle({
			tenant: "t-a",
			work_item_id: "T-1",
			request_id: "r2",
			status: "failed",
			usage: { prompt_total: 2000, prompt_cached: 0, completion_total: 0 },
		});
		expect(ledger.settlements()).toHaveLength(2);
		const totals = ledger.totals()["t-a"];
		expect(totals.requests).toBe(2);
		expect(totals.effective_compute).toBe(4000);
	});

	test("records without tenant or work_item_id stay unattributed", () => {
		const ledger = new SettlementLedger();
		const out = ledger.settle({ request_id: "r1", usage: {} });
		expect(out).toBeNull();
		expect(ledger.unattributed).toHaveLength(1);
	});

	test("unknown status throws", () => {
		const ledger = new SettlementLedger();
		expect(() =>
			ledger.settle({
				tenant: "t",
				work_item_id: "w",
				request_id: "r",
				status: "pending" as never,
			}),
		).toThrow(EfficiencyContractError);
	});

	test("tenant totals stay isolated for same-named work items", () => {
		const ledger = new SettlementLedger();
		for (const tenant of ["t-a", "t-b"]) {
			ledger.settle({
				tenant,
				work_item_id: "T-100",
				request_id: `${tenant}-r1`,
				usage: { prompt_total: 1000, prompt_cached: 0, completion_total: 0 },
			});
		}
		const totals = ledger.totals();
		expect(totals["t-a"].requests).toBe(1);
		expect(totals["t-b"].requests).toBe(1);
		expect(Object.keys(totals)).toHaveLength(2);
	});
});

describe("shared versioned fixture", () => {
	const fixturePath = join(
		import.meta.dir,
		"fixtures",
		"trace_metrics_v1.1.json",
	);

	test("fixture version matches contract and totals are machine-assertable", () => {
		const raw = JSON.parse(readFileSync(fixturePath, "utf8"));
		const fixture = loadEfficiencyFixture(raw);
		const ledger = new SettlementLedger();
		const duplicates = (raw as { duplicate_deliveries?: never[] })
			.duplicate_deliveries as never[] | undefined;
		const totals = projectToSettlements(ledger, [
			...(fixture.records ?? []),
			...(duplicates ?? []),
		]);
		expect(totals).toEqual(fixture.expected?.totals);
		expect(ledger.coverage()).toEqual(fixture.expected?.coverage);
	});

	test("version mismatch is rejected loudly", () => {
		expect(() => loadEfficiencyFixture({ version: "1.0" })).toThrow(
			EfficiencyContractError,
		);
	});
});

describe("TaskBudgetLedger", () => {
	function makeLedger(balance = 10000): TaskBudgetLedger {
		return new TaskBudgetLedger("t-a", "T-1", balance);
	}

	test("parallel branches draw the same balance and never exceed it", () => {
		const ledger = makeLedger(10000);
		const a = ledger.reserve(3000, 2000);
		const b = ledger.reserve(3000, 2000);
		expect(a.reserved_tokens).toBe(5000);
		expect(b.reserved_tokens).toBe(5000);
		expect(ledger.available()).toBe(0);
		expect(() => ledger.reserve(1, 1)).toThrow(BalanceExceeded);
	});

	test("planRequest reduces output first, rejects only when input cannot fit", () => {
		const ledger = makeLedger(10000);
		// Fits comfortably.
		expect(ledger.planRequest(2000, 4000)).toBe(4000);
		// Over budget: output shrinks, input keeps its estimate.
		expect(ledger.planRequest(9000, 4000)).toBe(1000);
		// Input alone cannot fit: reject before dispatch.
		expect(ledger.planRequest(11000, 100)).toBeNull();
	});

	test("settle charges real E and releases the reservation difference", () => {
		const ledger = makeLedger(10000);
		const res = ledger.reserve(5000, 4000);
		const record = ledger.settle(res.request_id, {
			prompt_total: 4000,
			prompt_cached: 1000,
			completion_total: 500,
		});
		expect(record?.metrics.effective_compute).toBe(3500);
		expect(ledger.available()).toBe(6500);
		expect(ledger.activeHolds()).toHaveLength(0);
	});

	test("settlement is idempotent on request_id (event replay)", () => {
		const ledger = makeLedger(10000);
		const res = ledger.reserve(1000, 1000);
		const first = ledger.settle(res.request_id, {
			prompt_total: 800,
			prompt_cached: 0,
			completion_total: 100,
		});
		const replay = ledger.settle(res.request_id, {
			prompt_total: 800,
			prompt_cached: 0,
			completion_total: 100,
		});
		expect(replay).toBeNull();
		expect(ledger.spent()).toBe(first?.metrics.effective_compute);
		expect(ledger.totals().requests).toBe(1);
	});

	test("failed attempts are billed, incomplete keeps known lower bound", () => {
		const ledger = makeLedger(10000);
		const res = ledger.reserve(1000, 1000);
		ledger.settle(
			res.request_id,
			{ prompt_total: 500, prompt_cached: 0, completion_total: 0 },
			"failed",
		);
		const res2 = ledger.reserve(1000, 1000);
		ledger.settle(
			res2.request_id,
			{ prompt_total: 1200, prompt_cached: 200, completion_total: 50 },
			"incomplete",
		);
		expect(ledger.spent()).toBe(500 + 1050);
	});

	test("cancelReservation releases the hold without billing", () => {
		const ledger = makeLedger(10000);
		const res = ledger.reserve(3000, 1000);
		expect(ledger.cancelReservation(res.request_id)).toBe(true);
		expect(ledger.available()).toBe(10000);
		expect(ledger.cancelReservation("missing")).toBe(false);
	});

	test("negative balance is rejected at construction", () => {
		expect(() => new TaskBudgetLedger("t", "w", -1)).toThrow(
			EfficiencyContractError,
		);
	});

	test("roles are attributed per settlement (brain/worker visible)", () => {
		const ledger = makeLedger(10000);
		const res = ledger.reserve(100, 100, { executor_role: "worker" });
		ledger.settle(res.request_id, {
			prompt_total: 50,
			prompt_cached: 0,
			completion_total: 10,
		});
		expect(ledger.totals().worker).toBe(1);
		expect(ledger.totals().brain).toBe(0);
	});
});

describe("TurnWasteTracker", () => {
	test("repeated error signatures count per task", () => {
		const waste = new TurnWasteTracker();
		expect(waste.recordError("T-1", "t1", "test_failed")).toBe(1);
		expect(waste.recordError("T-1", "t2", "test_failed")).toBe(2);
		expect(waste.recordError("T-1", "t3", "other_error")).toBe(1);
		expect(waste.repeatedErrors("T-1", "test_failed")).toBe(2);
	});

	test("format failures count once per turn per kind", () => {
		const waste = new TurnWasteTracker();
		expect(waste.recordFormatFailure("T-1", "t1", "json")).toBe(true);
		expect(waste.recordFormatFailure("T-1", "t1", "json")).toBe(false);
		expect(waste.recordFormatFailure("T-1", "t1", "xml")).toBe(true);
		expect(waste.recordFormatFailure("T-1", "t2", "json")).toBe(true);
	});

	test("fields surface repeated errors, format failures and compaction", () => {
		const waste = new TurnWasteTracker();
		waste.recordError("T-1", "t1", "test_failed");
		waste.recordFormatFailure("T-1", "t1", "json");
		waste.recordCompaction("T-1", "t1");
		const f = waste.fields("T-1", "t1", "test_failed");
		expect(f.repeated_error_count).toBe(1);
		expect(f.format_failure_this_turn).toBe(true);
		expect(f.compaction_evidence).toBe(true);
	});
});

describe("proposePolicyTransition (records only)", () => {
	test("decision order: limit hit wins CIRCUIT_BREAK", () => {
		const rec = proposePolicyTransition(0.5, 0, true, 0, true);
		expect(rec?.policy_transition).toBe("CIRCUIT_BREAK");
		expect(rec?.enforced).toBe(false);
		expect(rec?.stage).toBe("1b-record-only");
	});

	test("3rd repeated error without effective diff breaks the circuit", () => {
		expect(proposePolicyTransition(0.5, 3, false)?.policy_transition).toBe(
			"CIRCUIT_BREAK",
		);
		// With an effective diff it degrades instead.
		expect(proposePolicyTransition(0.5, 3, true)?.policy_transition).toBe(
			"DEGRADE",
		);
	});

	test("85% context or 2nd repeated error degrades", () => {
		expect(proposePolicyTransition(0.86)?.policy_transition).toBe("DEGRADE");
		expect(proposePolicyTransition(0.5, 2)?.policy_transition).toBe("DEGRADE");
	});

	test("70% context or waste > 25% warns compact", () => {
		expect(proposePolicyTransition(0.75)?.policy_transition).toBe(
			"WARN_COMPACT",
		);
		expect(proposePolicyTransition(0.5, 0, true, 0.3)?.policy_transition).toBe(
			"WARN_COMPACT",
		);
	});

	test("20% waste is a report alert, never a runtime action", () => {
		expect(proposePolicyTransition(0.5, 0, true, 0.2)).toBeNull();
		expect(proposePolicyTransition(0.5)).toBeNull();
	});
});

describe("identity parsing (env contract)", () => {
	test("valid identity parses", () => {
		const id = parseIdentity(
			JSON.stringify({
				tenant: "t-a",
				work_item_id: "T-1",
				attempt_id: "a1",
				executor_role: "worker",
				balance_max_compute_tokens: 200000,
			}),
		);
		expect(id?.tenant).toBe("t-a");
		expect(id?.balance_max_compute_tokens).toBe(200000);
	});

	test("missing tenant or work_item_id fails loudly (unattributed)", () => {
		// Production fail-open contract: broken identity = loud log + feature
		// disabled (null), never a throw into the CLI hot path.
		const errors: string[] = [];
		const orig = console.error;
		console.error = (msg: unknown) => errors.push(String(msg));
		try {
			expect(parseIdentity(JSON.stringify({ tenant: "t-a" }))).toBeNull();
			expect(errors.join("\n")).toContain("FUSION_TASK_IDENTITY invalid");
		} finally {
			console.error = orig;
		}
		expect(() => parseIdentity(undefined)).not.toThrow();
		expect(parseIdentity(undefined)).toBeNull();
	});

	test("broken JSON fails loudly", () => {
		const errors: string[] = [];
		const orig = console.error;
		console.error = (msg: unknown) => errors.push(String(msg));
		try {
			expect(parseIdentity("{not json")).toBeNull();
			expect(errors.join("\n")).toContain("FUSION_TASK_IDENTITY invalid");
		} finally {
			console.error = orig;
		}
	});

	test("settlement key missing-field detection", () => {
		const missing = settlementKeyMissingFields({
			tenant: "t",
			work_item_id: "w",
		});
		expect(missing).toContain("attempt_id");
		expect(missing).toContain("request_id");
		expect(missing).not.toContain("tenant");
	});
});
