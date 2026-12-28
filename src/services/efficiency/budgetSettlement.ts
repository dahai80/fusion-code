// RFC-012 stage 1b: attribute attempts and settle them against task budgets.
// TypeScript port of fusion_harness/budget_settlement.py (issue #279) for the
// fusion-code CLI consumer.
//
// - Every model call is correlated to
//   (tenant, work_item_id, attempt_id, turn_id, request_id); cross-entry
//   dispatches carry parent work_item_id plus entry_role (brain) /
//   executor_role (worker) so both usages stay separately visible.
// - Uncached-input + max-output is RESERVED from a per-task shared balance
//   BEFORE each call; parallel branches draw the same balance; over budget
//   calls are reduced (smaller max_output) or rejected before dispatch; on
//   completion the call settles on real usage and releases the difference.
// - Failed attempts are still billed with their actual compute; settlement
//   is idempotent under event replay.
// - Policy transitions (WARN_COMPACT / DEGRADE / CIRCUIT_BREAK) are emitted
//   as RECORDS ONLY in this stage; enforcement is stage 2a.

import { randomUUID } from "node:crypto";
import { logForDebugging } from "src/utils/debug.js";
import {
	computeUsageMetrics,
	EfficiencyContractError,
	type RawSettlementRecord,
	type SettlementLedger,
	type UsageMetrics,
} from "./contract.js";

export const RESERVATION_REJECTED = "rejected";

export type Reservation = {
	tenant: string;
	work_item_id: string;
	attempt_id: string;
	turn_id: string;
	request_id: string;
	reserved_tokens: number;
	entry_role: string;
	executor_role: string;
};

export class BalanceExceeded extends EfficiencyContractError {}

export type SettlementRecord = {
	tenant: string;
	work_item_id: string;
	status: string;
	request_id: string;
	metrics: UsageMetrics;
	entry_role: string;
	executor_role: string;
};

// Per-task shared compute balance over stage 0 settlement semantics.
// `balance_max_compute_tokens` is the task's hard cap on E. Reservations
// hold balance while calls are in flight; settle() charges the real E and
// releases the unused difference. Replaying the same settlement (same
// request_id) is a no-op, so event replay yields identical totals.
// Unfinished reservations hold until explicitly cancelled — a crash must
// cancel or settle; a leaked hold is visible in activeHolds().
export class TaskBudgetLedger {
	readonly tenant: string;
	readonly work_item_id: string;
	readonly balance_max_compute_tokens: number;
	private reservedTokens = 0;
	private settledTokens = 0;
	private holds = new Map<string, Reservation>();
	private settledKeys = new Set<string>();
	settlements: SettlementRecord[] = [];

	constructor(
		tenant: string,
		workItemId: string,
		balanceMaxComputeTokens: number,
	) {
		if (balanceMaxComputeTokens < 0) {
			throw new EfficiencyContractError("balance must be >= 0");
		}
		this.tenant = tenant;
		this.work_item_id = workItemId;
		this.balance_max_compute_tokens = balanceMaxComputeTokens;
		logForDebugging(
			`task budget ledger open tenant=${tenant} task=${workItemId} balance=${balanceMaxComputeTokens}`,
		);
	}

	available(): number {
		return (
			this.balance_max_compute_tokens - this.reservedTokens - this.settledTokens
		);
	}

	// Return the max_output to dispatch with, or null to reject. Over-budget
	// calls are REDUCED first (output shrinks, input keeps its estimate); only
	// a request whose uncached input alone cannot fit the balance is rejected
	// before dispatch.
	planRequest(
		uncachedEstimate: number,
		desiredMaxOutput: number,
	): number | null {
		const need = Math.trunc(uncachedEstimate) + Math.trunc(desiredMaxOutput);
		if (need <= this.available()) {
			return Math.trunc(desiredMaxOutput);
		}
		const reduced = this.available() - Math.trunc(uncachedEstimate);
		if (reduced > 0) {
			logForDebugging(
				`budget reduce tenant=${this.tenant} task=${this.work_item_id} desired_output=${desiredMaxOutput} allowed=${reduced}`,
			);
			return reduced;
		}
		logForDebugging(
			`budget reject tenant=${this.tenant} task=${this.work_item_id} uncached=${uncachedEstimate} available=${this.available()}`,
		);
		return null;
	}

	reserve(
		uncachedEstimate: number,
		maxOutput: number,
		fields?: Partial<
			Pick<
				Reservation,
				"attempt_id" | "turn_id" | "request_id" | "entry_role" | "executor_role"
			>
		>,
	): Reservation {
		const hold = Math.trunc(uncachedEstimate) + Math.trunc(maxOutput);
		if (hold > this.available()) {
			throw new BalanceExceeded(
				`task ${this.work_item_id} balance exceeded: hold=${hold} available=${this.available()}`,
			);
		}
		this.reservedTokens += hold;
		const res: Reservation = {
			tenant: this.tenant,
			work_item_id: this.work_item_id,
			attempt_id: fields?.attempt_id ?? "",
			turn_id: fields?.turn_id ?? "",
			request_id:
				fields?.request_id || randomUUID().replace(/-/g, "").slice(0, 12),
			reserved_tokens: hold,
			entry_role: fields?.entry_role ?? "",
			executor_role: fields?.executor_role ?? "",
		};
		this.holds.set(res.request_id, res);
		return res;
	}

	// Charge real usage (E) and release the reservation difference. Idempotent
	// on request_id. Failed attempts are billed with their actual usage.
	// Incomplete keeps the known lower bound.
	settle(
		requestId: string,
		usage: RawSettlementRecord["usage"],
		status = "settled",
	): SettlementRecord | null {
		if (this.settledKeys.has(requestId)) {
			logForDebugging(`settlement replay ignored request_id=${requestId}`);
			return null;
		}
		const metrics = computeUsageMetrics(
			usage?.prompt_total ?? 0,
			usage?.prompt_cached ?? 0,
			usage?.completion_total ?? 0,
			usage?.reasoning_tokens,
			usage?.visible_tokens,
		);
		const effective = metrics.effective_compute;
		const res = this.holds.get(requestId);
		if (res) {
			this.holds.delete(requestId);
			this.reservedTokens = Math.max(
				0,
				this.reservedTokens - res.reserved_tokens,
			);
		}
		// Charge at least what was actually spent; failed calls bill their
		// prompt compute too. Never negative (over-release is capped).
		this.settledKeys.add(requestId);
		const record: SettlementRecord = {
			tenant: this.tenant,
			work_item_id: this.work_item_id,
			status,
			request_id: requestId,
			metrics,
			entry_role: res?.entry_role ?? "",
			executor_role: res?.executor_role ?? "",
		};
		this.settlements.push(record);
		this.settledTokens += effective;
		logForDebugging(
			`settled task=${this.work_item_id} request=${requestId} E=${effective} status=${status} spent=${this.settledTokens}/${this.balance_max_compute_tokens}`,
		);
		return record;
	}

	cancelReservation(requestId: string): boolean {
		const res = this.holds.get(requestId);
		if (!res) {
			return false;
		}
		this.holds.delete(requestId);
		this.reservedTokens = Math.max(
			0,
			this.reservedTokens - res.reserved_tokens,
		);
		logForDebugging(
			`reservation cancelled task=${this.work_item_id} request=${requestId}`,
		);
		return true;
	}

	activeHolds(): string[] {
		return [...this.holds.keys()];
	}

	spent(): number {
		return this.settledTokens;
	}

	// Deterministic totals — identical under event replay.
	totals(): Record<string, number> {
		const out: Record<string, number> = {
			settled_tokens: this.settledTokens,
			reserved_tokens: this.reservedTokens,
			requests: this.settledKeys.size,
		};
		for (const role of ["brain", "worker"]) {
			out[role] = this.settlements.filter(
				(s) => s.entry_role === role || s.executor_role === role,
			).length;
		}
		return out;
	}
}

// Turn-level waste fields (issue #279 scope): repeated error signatures,
// protocol/format failures counted ONCE per turn, and compaction evidence.
// Deterministic, per task.
export class TurnWasteTracker {
	private errorTurns = new Map<string, Map<string, number>>();
	private formatFailures = new Map<string, Set<string>>();
	private compactions = new Map<string, Set<string>>();

	recordError(
		workItemId: string,
		_turnId: string,
		errorSignature: string,
	): number {
		let turns = this.errorTurns.get(workItemId);
		if (!turns) {
			turns = new Map();
			this.errorTurns.set(workItemId, turns);
		}
		const sig = String(errorSignature ?? "");
		turns.set(sig, (turns.get(sig) ?? 0) + 1);
		return turns.get(sig) ?? 0;
	}

	repeatedErrors(workItemId: string, errorSignature: string): number {
		return (
			this.errorTurns.get(workItemId)?.get(String(errorSignature ?? "")) ?? 0
		);
	}

	// True when this is the FIRST protocol/format failure for the turn
	// (counted once per turn for waste attribution).
	recordFormatFailure(
		workItemId: string,
		turnId: string,
		kind: string,
	): boolean {
		const key = `${workItemId}:${turnId}`;
		let kinds = this.formatFailures.get(key);
		if (!kinds) {
			kinds = new Set();
			this.formatFailures.set(key, kinds);
		}
		const first = !kinds.has(kind);
		kinds.add(kind);
		return first;
	}

	recordCompaction(workItemId: string, turnId: string): void {
		let set = this.compactions.get(workItemId);
		if (!set) {
			set = new Set();
			this.compactions.set(workItemId, set);
		}
		set.add(turnId);
	}

	fields(
		workItemId: string,
		turnId: string,
		errorSignature = "",
	): Record<string, unknown> {
		return {
			repeated_error_count: this.repeatedErrors(workItemId, errorSignature),
			format_failure_this_turn: this.formatFailures.get(
				`${workItemId}:${turnId}`,
			)
				? this.formatFailures.get(`${workItemId}:${turnId}`)?.size > 0
				: false,
			compaction_evidence:
				this.compactions.get(workItemId)?.has(turnId) ?? false,
		};
	}
}

export type PolicyTransition = "WARN_COMPACT" | "DEGRADE" | "CIRCUIT_BREAK";

export const POLICY_LEVELS: readonly PolicyTransition[] = [
	"WARN_COMPACT",
	"DEGRADE",
	"CIRCUIT_BREAK",
];

export type PolicyTransitionRecord = {
	policy_transition: PolicyTransition;
	reason: string;
	context_utilization: number;
	repeated_error_count: number;
	waste_ratio: number;
	enforced: false;
	stage: "1b-record-only";
};

// Stage 1b: RECORD ONLY — no enforcement. Decision order per design:
// budget/turn limit or 3rd repeated error without an effective diff ->
// CIRCUIT_BREAK; 85% or 2nd repeated error -> DEGRADE; 70% or waste > 25%
// -> WARN_COMPACT (compact once per window). The 20% waste threshold is a
// report alert, never a runtime action.
export function proposePolicyTransition(
	contextUtilization: number,
	repeatedErrorCount = 0,
	hasEffectiveDiff = true,
	wasteRatio = 0,
	limitHit = false,
	compactedThisWindow = false,
): PolicyTransitionRecord | null {
	let transition: PolicyTransition | null = null;
	let reason = "";
	if (limitHit || (repeatedErrorCount >= 3 && !hasEffectiveDiff)) {
		transition = "CIRCUIT_BREAK";
		reason = "limit hit or 3rd repeated error without diff";
	} else if (contextUtilization >= 0.85 || repeatedErrorCount >= 2) {
		transition = "DEGRADE";
		reason = "context 85%+ or 2nd repeated error";
	} else if (
		(contextUtilization >= 0.7 || wasteRatio > 0.25) &&
		!compactedThisWindow
	) {
		transition = "WARN_COMPACT";
		reason = "context 70%+ or waste >25% (once per window)";
	}
	if (transition === null) {
		return null;
	}
	const record: PolicyTransitionRecord = {
		policy_transition: transition,
		reason,
		context_utilization: Math.round(contextUtilization * 10000) / 10000,
		repeated_error_count: repeatedErrorCount,
		waste_ratio: Math.round(wasteRatio * 10000) / 10000,
		enforced: false,
		stage: "1b-record-only",
	};
	logForDebugging(`policy transition proposed ${transition} (${reason})`);
	return record;
}

// Fold raw call records (with console-side aggregates present) into the
// stage 0 ledger: request_id keying guarantees the parent total equals the
// sum of UNIQUE requests — duplicated console aggregates are no-ops.
export function projectToSettlements(
	ledger: SettlementLedger,
	records: RawSettlementRecord[],
): Record<string, Record<string, number>> {
	for (const rec of records) {
		ledger.settle(rec);
	}
	return ledger.totals();
}
