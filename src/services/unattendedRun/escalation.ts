import { createHash } from "node:crypto";
import { logForDebugging } from "src/utils/debug.js";

// CODE-01 requirements 3+4: normalized error fingerprints drive recovery
// (never silently retry the same failed patch) and escalation discipline
// (two consecutive identical normalized operational errors trigger exactly
// one escalation decision; a denied security action is never escalated into
// a permitted one).

export function normalizeErrorFingerprint(raw: string): string {
	const normalized = raw
		.toLowerCase()
		// strip hex hashes, timestamps, durations, and long digit runs
		.replace(/\b[0-9a-f]{8,}\b/g, "<hex>")
		.replace(/\d{4}-\d{2}-\d{2}[t ][\d:.]+z?/g, "<time>")
		.replace(/\b\d+(\.\d+)+(ms|s|m|h)\b/g, "<dur>")
		.replace(/\/[\w./-]+/g, "<path>")
		.replace(/\d+/g, "<n>")
		.replace(/\s+/g, " ")
		.trim();
	return createHash("sha256").update(normalized).digest("hex").slice(0, 16);
}

export type EscalationState = {
	lastFingerprint: string | null;
	consecutiveIdentical: number;
	escalationSpentOnFingerprint: string | null;
};

export function newEscalationState(): EscalationState {
	return {
		lastFingerprint: null,
		consecutiveIdentical: 0,
		escalationSpentOnFingerprint: null,
	};
}

export type EscalationDecision = {
	escalate: boolean;
	reason: string;
};

// Called after every failure with its fingerprint. Security denials map to a
// terminal decision regardless of history: a denied security action is never
// escalated into a permitted one.
export function nextEscalationDecision(
	state: EscalationState,
	fingerprint: string,
	category: "operational" | "security_denial",
): EscalationDecision {
	if (category === "security_denial") {
		logForDebugging(
			`unattendedRun security denial ${fingerprint}: escalation refused`,
		);
		return {
			escalate: false,
			reason: "security denial is terminal and never escalated",
		};
	}
	if (state.escalationSpentOnFingerprint === fingerprint) {
		return {
			escalate: false,
			reason: "escalation already spent on this error fingerprint",
		};
	}
	if (state.lastFingerprint === fingerprint) {
		state.consecutiveIdentical += 1;
	} else {
		state.lastFingerprint = fingerprint;
		state.consecutiveIdentical = 1;
	}
	if (state.consecutiveIdentical >= 2) {
		state.escalationSpentOnFingerprint = fingerprint;
		state.consecutiveIdentical = 0;
		logForDebugging(
			`unattendedRun operational error ${fingerprint} repeated: one escalation granted`,
		);
		return {
			escalate: true,
			reason: "two consecutive identical normalized operational errors",
		};
	}
	return { escalate: false, reason: "first occurrence of this fingerprint" };
}
