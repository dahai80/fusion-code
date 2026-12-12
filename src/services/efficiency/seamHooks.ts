// Efficiency hooks for the LLM seam (issue #506): budget planning before
// dispatch, usage capture during streaming, settlement on the final frame.
// All hooks no-op when FUSION_TASK_IDENTITY is absent (feature OFF, zero
// behavior change).

import { roughTokenCountEstimationForMessages } from "src/services/tokenEstimation.js";
import { logForDebugging } from "src/utils/debug.js";
import { BalanceExceeded, type Reservation } from "./budgetSettlement.js";
import {
	currentTurnId,
	emitBreakReport,
	emitEfficiencyRecord,
	emitPolicyTransition,
	getTaskBudgetLedger,
	getTaskIdentity,
	getTurnWasteTracker,
	isEfficiencyActive,
} from "./identity.js";

export type SeamDispatchPlan = {
	// Adjusted max_output to dispatch with (may be reduced); null = reject
	// before dispatch.
	maxOutputTokens: number | null;
	reservation: Reservation | null;
	uncachedEstimate: number;
};

type RawUsage = {
	prompt_total: number;
	prompt_cached: number;
	completion_total: number;
};

export type EfficiencyStreamUsage = RawUsage & {
	requestId: string;
	reasoning_tokens: number | null;
	visible_tokens: number | null;
	done: boolean;
};

// Pre-dispatch: reserve uncached-input + max-output from the shared task
// balance; over-budget calls are reduced (smaller max_output) or rejected.
export function efficiencyBeforeDispatch(params: {
	messages: unknown;
	maxTokens: number | null;
	model: string;
}): SeamDispatchPlan {
	const empty: SeamDispatchPlan = {
		maxOutputTokens: null,
		reservation: null,
		uncachedEstimate: 0,
	};
	if (!isEfficiencyActive()) {
		return empty;
	}
	const ledger = getTaskBudgetLedger();
	if (!ledger) {
		return empty;
	}
	const identity = getTaskIdentity();
	let uncachedEstimate = 0;
	try {
		const estimate = roughTokenCountEstimationForMessages(
			params.messages as never,
		);
		uncachedEstimate = Math.max(0, Math.trunc(Number(estimate) || 0));
	} catch (error) {
		logForDebugging(
			`efficiency token estimate failed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	const desired = Math.max(0, Math.trunc(params.maxTokens ?? 8192));
	const planned = ledger.planRequest(uncachedEstimate, desired);
	if (planned === null) {
		void emitPolicyTransition(1, 0, true, 0, true);
		void emitBreakReport(
			`budget exhausted before dispatch: uncached_estimate=${uncachedEstimate} available=${ledger.available()}`,
		);
		return { ...empty, maxOutputTokens: null, uncachedEstimate };
	}
	try {
		const reservation = ledger.reserve(uncachedEstimate, planned, {
			attempt_id: identity?.attempt_id ?? "",
			turn_id: currentTurnId(),
			entry_role: identity?.entry_role ?? "",
			executor_role: identity?.executor_role ?? "",
		});
		return {
			maxOutputTokens: planned,
			reservation,
			uncachedEstimate,
		};
	} catch (error) {
		if (error instanceof BalanceExceeded) {
			void emitPolicyTransition(1, 0, true, 0, true);
			void emitBreakReport(
				`balance exceeded on reserve: hold=${uncachedEstimate + planned} available=${ledger.available()}`,
			);
			return { ...empty, uncachedEstimate };
		}
		throw error;
	}
}

// Per-part usage capture from SSE SDK parts (message_start carries input
// side incl. cache fields; message_delta carries cumulative output).
export function captureEfficiencyUsage(
	part: unknown,
	usage: EfficiencyStreamUsage,
): void {
	if (!part || typeof part !== "object") {
		return;
	}
	const type = (part as { type?: unknown }).type;
	if (type === "message_start") {
		const msg = (
			part as {
				message?: {
					usage?: {
						input_tokens?: unknown;
						output_tokens?: unknown;
						cache_read_input_tokens?: unknown;
						cache_creation_input_tokens?: unknown;
					};
				};
			}
		).message;
		const u = msg?.usage;
		if (!u) {
			return;
		}
		if (typeof u.input_tokens === "number") {
			usage.prompt_total += Math.max(0, Math.trunc(u.input_tokens));
		}
		if (typeof u.cache_read_input_tokens === "number") {
			usage.prompt_cached += Math.max(0, Math.trunc(u.cache_read_input_tokens));
		}
		if (typeof u.cache_creation_input_tokens === "number") {
			usage.prompt_total += Math.max(
				0,
				Math.trunc(u.cache_creation_input_tokens),
			);
		}
		if (typeof u.output_tokens === "number") {
			usage.completion_total = Math.max(
				usage.completion_total,
				Math.trunc(u.output_tokens),
			);
		}
	} else if (type === "message_delta") {
		const u = (part as { usage?: { output_tokens?: unknown } }).usage;
		if (u && typeof u.output_tokens === "number") {
			usage.completion_total = Math.max(
				usage.completion_total,
				Math.trunc(u.output_tokens),
			);
		}
	}
}

// Final-frame settlement (contract: streaming settles on the final frame;
// cancel/timeout/crash keeps the known lower bound marked incomplete).
export async function efficiencySettle(
	reservation: Reservation | null,
	usage: EfficiencyStreamUsage,
	streamError: unknown,
	gatewayRequestId?: string,
): Promise<void> {
	if (!isEfficiencyActive() || !reservation) {
		return;
	}
	const ledger = getTaskBudgetLedger();
	if (!ledger) {
		return;
	}
	const status = streamError ? "incomplete" : "settled";
	const record = ledger.settle(reservation.request_id, usage, status);
	if (!record) {
		return;
	}
	const identity = getTaskIdentity();
	const balance = identity?.balance_max_compute_tokens ?? 0;
	console.error(
		`[efficiency] settled request=${reservation.request_id} E=${record.metrics.effective_compute} status=${status} budget remaining=${ledger.available()}/${balance}`,
	);
	await emitEfficiencyRecord({
		kind: "settlement",
		session_id: (await import("src/bootstrap/state.js")).getSessionId(),
		turn_id: reservation.turn_id || currentTurnId(),
		tenant: record.tenant,
		work_item_id: record.work_item_id,
		attempt_id: reservation.attempt_id,
		request_id: reservation.request_id,
		gateway_request_id: gatewayRequestId ?? null,
		status,
		provider: "fusion-code-seam",
		model: null,
		estimated: false,
		metrics: record.metrics,
	});
	if (streamError) {
		logForDebugging(
			`stream settled incomplete request=${reservation.request_id}: ${streamError instanceof Error ? streamError.message : String(streamError)}`,
		);
	}
	// Records-only transitions: utilization = share of balance consumed.
	const utilization = balance > 0 ? Math.min(1, ledger.spent() / balance) : 0;
	const waste = getTurnWasteTracker();
	const repeated = waste.repeatedErrors(
		identity?.work_item_id ?? "",
		"test_failed",
	);
	await emitPolicyTransition(
		utilization,
		repeated,
		true,
		0,
		ledger.available() <= 0,
	);
}
