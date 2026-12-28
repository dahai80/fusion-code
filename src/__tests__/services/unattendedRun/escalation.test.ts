import { describe, expect, test } from "bun:test";
import {
	newEscalationState,
	nextEscalationDecision,
	normalizeErrorFingerprint,
} from "src/services/unattendedRun/escalation.js";

describe("normalizeErrorFingerprint", () => {
	test("same error shape maps to same fingerprint despite variable parts", () => {
		const a = normalizeErrorFingerprint(
			"Error: ENOENT: no such file /tmp/run-123/output-a1b2c3d4.json at 2026-12-27T10:00:00Z",
		);
		const b = normalizeErrorFingerprint(
			"error: enoent: no such file /tmp/run-456/output-ff00ff00.json at 2026-12-27T11:30:00Z",
		);
		expect(a).toBe(b);
	});

	test("different errors map to different fingerprints", () => {
		const a = normalizeErrorFingerprint("connection refused to host");
		const b = normalizeErrorFingerprint("permission denied for file");
		expect(a).not.toBe(b);
	});

	test("fingerprint is short and stable", () => {
		const fp = normalizeErrorFingerprint("boom");
		expect(fp).toMatch(/^[0-9a-f]{16}$/);
		expect(fp).toBe(normalizeErrorFingerprint("boom"));
	});
});

describe("nextEscalationDecision", () => {
	test("first occurrence does not escalate", () => {
		const state = newEscalationState();
		const decision = nextEscalationDecision(state, "fp1", "operational");
		expect(decision.escalate).toBe(false);
	});

	test("two consecutive identical operational errors escalate exactly once", () => {
		const state = newEscalationState();
		expect(nextEscalationDecision(state, "fp1", "operational").escalate).toBe(
			false,
		);
		const second = nextEscalationDecision(state, "fp1", "operational");
		expect(second.escalate).toBe(true);
		const third = nextEscalationDecision(state, "fp1", "operational");
		expect(third.escalate).toBe(false);
		expect(third.reason).toContain("already spent");
	});

	test("alternating fingerprints never escalate", () => {
		const state = newEscalationState();
		expect(nextEscalationDecision(state, "a", "operational").escalate).toBe(
			false,
		);
		expect(nextEscalationDecision(state, "b", "operational").escalate).toBe(
			false,
		);
		expect(nextEscalationDecision(state, "a", "operational").escalate).toBe(
			false,
		);
	});

	test("security denial never escalates regardless of repetition", () => {
		const state = newEscalationState();
		const first = nextEscalationDecision(state, "sec", "security_denial");
		const second = nextEscalationDecision(state, "sec", "security_denial");
		expect(first.escalate).toBe(false);
		expect(second.escalate).toBe(false);
		expect(first.reason).toContain("never escalated");
	});
});
