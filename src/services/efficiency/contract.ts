// RFC-012 stage 0: frozen usage, outcome and cohort contracts.
// TypeScript port of fusion_harness/efficiency_contract.py (issue #278) so the
// fusion-code CLI consumer settles against the exact same TraceRecord.metrics@1.1
// write contract as the harness, gateway, ops and eval.
//
// Metric formulas (design.md verdict):
// - U = prompt_total - prompt_cached          (uncached input)
// - O, R split out of completion when the provider bundles them
//   (R explicit > O explicit > R = 0 and O = completion_total)
// - E = U + R + O   (effective compute, hard cap)
// - L = prompt_total + R + O        (ledger volume)
// Tool input is a prompt subset and is never added twice.

import { logForDebugging } from "src/utils/debug.js";

export const METRICS_SCHEMA_VERSION = "1.1";
export const SETTLEMENT_KEY_FIELDS = [
	"tenant",
	"work_item_id",
	"attempt_id",
	"turn_id",
	"request_id",
] as const;

export type SettlementKeyFields = (typeof SETTLEMENT_KEY_FIELDS)[number];

export type SettlementStatus = "settled" | "failed" | "incomplete";

const TERMINAL_STATUSES: readonly SettlementStatus[] = [
	"settled",
	"failed",
	"incomplete",
];

export class EfficiencyContractError extends Error {}

export type UsageMetrics = {
	schema_version: string;
	prompt_total: number;
	prompt_cached: number;
	uncached_input: number;
	reasoning: number;
	visible_output: number;
	effective_compute: number;
	ledger_volume: number;
};

export function computeUsageMetrics(
	promptTotal: number,
	promptCached: number,
	completionTotal: number,
	reasoningTokens?: number | null,
	visibleTokens?: number | null,
): UsageMetrics {
	promptTotal = Math.trunc(promptTotal || 0);
	promptCached = Math.trunc(promptCached || 0);
	completionTotal = Math.trunc(completionTotal || 0);
	if (promptCached < 0 || promptCached > promptTotal) {
		throw new EfficiencyContractError(
			`invalid cache report: prompt_cached=${promptCached} prompt_total=${promptTotal}`,
		);
	}
	if (completionTotal < 0) {
		throw new EfficiencyContractError(
			`invalid completion_total=${completionTotal}`,
		);
	}
	let reasoning: number;
	if (reasoningTokens == null && visibleTokens == null) {
		reasoning = 0;
	} else if (reasoningTokens != null) {
		reasoning = Math.trunc(reasoningTokens);
		if (reasoning < 0 || reasoning > completionTotal) {
			throw new EfficiencyContractError(
				`reasoning_tokens=${reasoning} out of range for completion_total=${completionTotal}`,
			);
		}
	} else {
		const visible = Math.trunc(visibleTokens ?? 0);
		if (visible < 0 || visible > completionTotal) {
			throw new EfficiencyContractError(
				`visible_tokens=${visible} out of range for completion_total=${completionTotal}`,
			);
		}
		reasoning = completionTotal - visible;
	}
	const uncached = promptTotal - promptCached;
	const visibleOut = completionTotal - reasoning;
	return {
		schema_version: METRICS_SCHEMA_VERSION,
		prompt_total: promptTotal,
		prompt_cached: promptCached,
		uncached_input: uncached,
		reasoning,
		visible_output: visibleOut,
		effective_compute: uncached + reasoning + visibleOut,
		ledger_volume: promptTotal + reasoning + visibleOut,
	};
}

export type BudgetLimits = {
	max_compute_tokens?: number | null;
	max_output_tokens?: number | null;
	max_turns?: number | null;
};

// Versioned budget naming: `max_compute_tokens` (hard cap on E) replaces
// the ambiguous `max_uncached_tokens`. The legacy key is removed (never
// honored under two names) and the migration is logged.
export function migrateBudgetName<
	T extends Record<string, unknown | undefined>,
>(limits: T | undefined | null): T {
	const out = { ...(limits ?? ({} as T)) } as Record<string, unknown>;
	if ("max_uncached_tokens" in out) {
		const legacy = out["max_uncached_tokens"];
		delete out["max_uncached_tokens"];
		if (!("max_compute_tokens" in out)) {
			out["max_compute_tokens"] = legacy;
		}
		logForDebugging(
			`migrated legacy budget key max_uncached_tokens=${String(legacy)} to max_compute_tokens`,
		);
	}
	return out as T;
}

export type RawSettlementRecord = {
	tenant?: string;
	work_item_id?: string;
	attempt_id?: string;
	turn_id?: string;
	request_id?: string;
	status?: string;
	estimated?: boolean;
	provider?: string | null;
	model?: string | null;
	usage?: {
		prompt_total?: number;
		prompt_cached?: number;
		completion_total?: number;
		reasoning_tokens?: number | null;
		visible_tokens?: number | null;
	};
};

export type Settlement = {
	schema_version: string;
	key: Record<SettlementKeyFields, string>;
	status: SettlementStatus;
	estimated: boolean;
	provider: string | null;
	model: string | null;
	metrics: UsageMetrics;
};

type SettlementKey = Record<SettlementKeyFields, string>;

function settlementKeyOf(record: RawSettlementRecord): SettlementKey | null {
	const tenant = String(record.tenant ?? "");
	const workItem = String(record.work_item_id ?? "");
	if (!tenant || !workItem) {
		return null;
	}
	const key = {} as SettlementKey;
	for (const field of SETTLEMENT_KEY_FIELDS) {
		key[field] = String((record as Record<string, unknown>)[field] ?? "");
	}
	return key;
}

// Idempotent TraceRecord.metrics@1.1 settlement sink.
// - one settlement per SETTLEMENT_KEY_FIELDS; replays no-op
// - failed requests are billed (new request_id = new settlement)
// - incomplete records count their known lower bound, flagged
// - records without tenant or work_item_id stay unattributed
export class SettlementLedger {
	private settled = new Map<string, Settlement>();
	unattributed: RawSettlementRecord[] = [];
	replays = 0;

	settle(record: RawSettlementRecord): Settlement | null {
		const status = String(record.status ?? "settled") as SettlementStatus;
		if (!TERMINAL_STATUSES.includes(status)) {
			throw new EfficiencyContractError(`unknown settlement status: ${status}`);
		}
		const key = settlementKeyOf(record);
		if (key === null) {
			this.unattributed.push(record);
			logForDebugging(
				`unattributed settlement dropped: request_id=${record.request_id ?? ""}`,
			);
			return null;
		}
		const mapKey = SETTLEMENT_KEY_FIELDS.map((f) => key[f]).join("\u0000");
		const existing = this.settled.get(mapKey);
		if (existing) {
			this.replays += 1;
			return existing;
		}
		const usage = record.usage ?? {};
		const metrics = computeUsageMetrics(
			usage.prompt_total ?? 0,
			usage.prompt_cached ?? 0,
			usage.completion_total ?? 0,
			usage.reasoning_tokens,
			usage.visible_tokens,
		);
		const settlement: Settlement = {
			schema_version: METRICS_SCHEMA_VERSION,
			key,
			status,
			estimated: Boolean(record.estimated),
			provider: record.provider ?? null,
			model: record.model ?? null,
			metrics,
		};
		this.settled.set(mapKey, settlement);
		return settlement;
	}

	settlements(): Settlement[] {
		return [...this.settled.values()];
	}

	// Per-tenant totals over unique settlements (tenant isolation: keys are
	// tenant-first, no cross-tenant aggregation).
	totals(): Record<string, Record<string, number>> {
		const out: Record<string, Record<string, number>> = {};
		for (const s of this.settled.values()) {
			const tenant = s.key.tenant;
			let bucket = out[tenant];
			if (!bucket) {
				bucket = {
					effective_compute: 0,
					ledger_volume: 0,
					uncached_input: 0,
					requests: 0,
				};
				out[tenant] = bucket;
			}
			bucket.effective_compute += s.metrics.effective_compute;
			bucket.ledger_volume += s.metrics.ledger_volume;
			bucket.uncached_input += s.metrics.uncached_input;
			bucket.requests += 1;
		}
		return out;
	}

	coverage(): { settled: number; unattributed: number; replays: number } {
		return {
			settled: this.settled.size,
			unattributed: this.unattributed.length,
			replays: this.replays,
		};
	}
}

export type EfficiencyFixture = {
	schema?: string;
	version?: string;
	records?: RawSettlementRecord[];
	expected?: {
		totals?: Record<string, Record<string, number>>;
		coverage?: { settled: number; unattributed: number; replays: number };
	};
};

// Load a versioned efficiency fixture; the fixture version must match the
// contract this module implements.
export function loadEfficiencyFixture(input: unknown): EfficiencyFixture {
	const fixture = input as EfficiencyFixture;
	const version = String(fixture?.version ?? "");
	if (version !== METRICS_SCHEMA_VERSION) {
		throw new EfficiencyContractError(
			`fixture version ${version} does not match contract ${METRICS_SCHEMA_VERSION}`,
		);
	}
	return fixture;
}
