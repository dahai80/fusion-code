import { describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createLedger,
	LedgerConflictError,
	loadLedger,
	markApplied,
	markVerified,
	recordFailure,
	resumePoint,
	saveLedger,
} from "src/services/unattendedRun/ledger.js";

async function tempHome(): Promise<string> {
	return mkdtemp(join(tmpdir(), "unattended-ledger-"));
}

describe("ledger persistence", () => {
	test("round-trips through disk", async () => {
		const home = await tempHome();
		const ledger = createLedger("run-1", "plan-sha");
		markVerified(ledger, "n1", "abc1234");
		await saveLedger(home, ledger);
		const loaded = await loadLedger(home, "run-1");
		expect(loaded?.nodes.n1.status).toBe("verified");
		expect(loaded?.nodes.n1.commit).toBe("abc1234");
	});

	test("missing ledger loads as null", async () => {
		const home = await tempHome();
		expect(await loadLedger(home, "nope")).toBeNull();
	});
});

describe("resume contract", () => {
	test("starts at first pending node", () => {
		const ledger = createLedger("run-1", "sha");
		const point = resumePoint(ledger, ["a", "b", "c"]);
		expect(point).toEqual({ action: "run_node", nodeId: "a" });
	});

	test("verified nodes are skipped, not re-applied", () => {
		const ledger = createLedger("run-1", "sha");
		markVerified(ledger, "a", "c1");
		markVerified(ledger, "b", "c2");
		expect(resumePoint(ledger, ["a", "b", "c"])).toEqual({
			action: "run_node",
			nodeId: "c",
		});
	});

	test("failed node with same fingerprint blocks silent retry", () => {
		const ledger = createLedger("run-1", "sha");
		recordFailure(ledger, "a", "fp1", "boom");
		const point = resumePoint(ledger, ["a", "b"], "fp1");
		expect(point.action).toBe("blocked");
	});

	test("failed node with a new fingerprint is re-runnable", () => {
		const ledger = createLedger("run-1", "sha");
		recordFailure(ledger, "a", "fp1", "boom");
		const point = resumePoint(ledger, ["a", "b"], "fp2");
		expect(point).toEqual({ action: "run_node", nodeId: "a" });
	});

	test("complete plan reports completion", () => {
		const ledger = createLedger("run-1", "sha");
		markVerified(ledger, "a", "c1");
		expect(resumePoint(ledger, ["a"])).toEqual({ action: "run_complete" });
	});
});

describe("conflict guards", () => {
	test("double-verify is rejected", () => {
		const ledger = createLedger("run-1", "sha");
		markVerified(ledger, "a", "c1");
		expect(() => markVerified(ledger, "a", "c2")).toThrow(LedgerConflictError);
	});

	test("failing a verified node is rejected", () => {
		const ledger = createLedger("run-1", "sha");
		markVerified(ledger, "a", "c1");
		expect(() => recordFailure(ledger, "a", "fp", "x")).toThrow(
			LedgerConflictError,
		);
	});

	test("attempts counter increments on repeated failures", () => {
		const ledger = createLedger("run-1", "sha");
		recordFailure(ledger, "a", "fp1", "x");
		recordFailure(ledger, "a", "fp2", "y");
		expect(ledger.nodes.a.attempts).toBe(2);
		expect(ledger.nodes.a.errorFingerprint).toBe("fp2");
	});

	test("applied status is preserved by resume scan", () => {
		const ledger = createLedger("run-1", "sha");
		markApplied(ledger, "a");
		expect(ledger.nodes.a.status).toBe("applied");
		expect(resumePoint(ledger, ["a", "b"])).toEqual({
			action: "run_node",
			nodeId: "b",
		});
	});
});
