// RFC-012 stage 1b CLI consumer wiring (issue #506): task identity,
// turn state, record sink and CLI-visible budget surface.
//
// Activation: FUSION_TASK_IDENTITY env (JSON) set by the dispatcher
// (fusion-console brain/worker orchestration or an operator):
//   {"tenant":"t","work_item_id":"T-1","attempt_id":"a1",
//    "entry_role":"","executor_role":"worker",
//    "balance_max_compute_tokens":200000}
// Absent or invalid = feature OFF, zero behavior change (same pattern as
// FUSION_CODE_OUTCOME_CAPTURE).
//
// Optional env:
// - FUSION_TASK_TURN_ID — explicit turn id for dispatched single-turn runs
// - FUSION_CODE_EFFICIENCY_SINK — NDJSON path; every record also appends
//   there when set (one JSON object per line, replay-safe by request_id)
//
// Records-only stage: transitions are logged and surfaced, never enforced.

import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { getSessionId } from "src/bootstrap/state.js";
import { logForDebugging } from "src/utils/debug.js";
import { getFusionConfigHomeDir } from "src/utils/envUtils.js";
import {
	type PolicyTransitionRecord,
	proposePolicyTransition,
	TaskBudgetLedger,
	TurnWasteTracker,
} from "./budgetSettlement.js";
import {
	EfficiencyContractError,
	SETTLEMENT_KEY_FIELDS,
	type SettlementStatus,
} from "./contract.js";

export type TaskIdentity = {
	tenant: string;
	work_item_id: string;
	attempt_id: string;
	entry_role: string;
	executor_role: string;
	balance_max_compute_tokens: number;
};

type EfficiencyState = {
	identity: TaskIdentity | null;
	ledger: TaskBudgetLedger | null;
	waste: TurnWasteTracker;
	turnId: string;
	requestSeq: number;
	compactedThisWindow: boolean;
	transitionWindowStart: number;
	sinkPath: string | null;
};

const TRANSITION_WINDOW_MS = 10 * 60 * 1000;
const state: EfficiencyState = {
	identity: null,
	ledger: null,
	waste: new TurnWasteTracker(),
	turnId: "",
	requestSeq: 0,
	compactedThisWindow: false,
	transitionWindowStart: 0,
	sinkPath: null,
};

export function parseIdentity(raw: string | undefined): TaskIdentity | null {
	if (!raw) {
		return null;
	}
	try {
		const obj = JSON.parse(raw) as Record<string, unknown>;
		const tenant = String(obj.tenant ?? "");
		const workItemId = String(obj.work_item_id ?? "");
		if (!tenant || !workItemId) {
			throw new EfficiencyContractError(
				"missing tenant or work_item_id — usage stays unattributed",
			);
		}
		return {
			tenant,
			work_item_id: workItemId,
			attempt_id: String(obj.attempt_id ?? ""),
			entry_role: String(obj.entry_role ?? ""),
			executor_role: String(obj.executor_role ?? ""),
			balance_max_compute_tokens: Math.trunc(
				Number(obj.balance_max_compute_tokens ?? 0),
			),
		};
	} catch (error) {
		// Fail-open: a broken identity must never block the CLI, but it must
		// be loud — unattributed usage is a governance failure, not a zero.
		console.error(
			`[efficiency] FUSION_TASK_IDENTITY invalid, attribution disabled: ${error instanceof Error ? error.message : String(error)}`,
		);
		return null;
	}
}

// Lazy init on first use so importing the module stays free when off.
function ensureState(): EfficiencyState {
	if (state.identity === null && !state.ledger) {
		const identity = parseIdentity(process.env.FUSION_TASK_IDENTITY);
		if (identity) {
			state.identity = identity;
			state.ledger = new TaskBudgetLedger(
				identity.tenant,
				identity.work_item_id,
				identity.balance_max_compute_tokens,
			);
			state.turnId = process.env.FUSION_TASK_TURN_ID || "turn-0";
			const sink = process.env.FUSION_CODE_EFFICIENCY_SINK;
			state.sinkPath = sink?.trim() ? sink.trim() : null;
			console.error(
				`[efficiency] attribution active tenant=${identity.tenant} task=${identity.work_item_id} attempt=${identity.attempt_id || "-"} balance=${identity.balance_max_compute_tokens}`,
			);
		} else if (process.env.FUSION_TASK_IDENTITY !== undefined) {
			// Mark as "consumed" so we do not re-parse and re-error per request.
			state.identity = null;
			state.ledger = null;
			state.turnId = "";
		}
	}
	return state;
}

export function isEfficiencyActive(): boolean {
	const s = ensureState();
	return s.ledger !== null;
}

// Test-only: clear the env-gated singleton so the next ensureState() call
// re-parses the current env. Never call from production code.
export function resetEfficiencyStateForTests(): void {
	state.identity = null;
	state.ledger = null;
	state.turnId = "";
	state.requestSeq = 0;
	state.compactedThisWindow = false;
	state.transitionWindowStart = 0;
	state.sinkPath = null;
}

export function getTaskIdentity(): TaskIdentity | null {
	return ensureState().identity;
}

// Turn boundary from the query loop. Explicit env turn id wins for
// dispatched single-turn runs; otherwise turn-<turnCount>.
export function beginEfficiencyTurn(turnCount: number): void {
	const s = ensureState();
	if (!s.ledger) {
		return;
	}
	s.turnId = process.env.FUSION_TASK_TURN_ID || `turn-${turnCount}`;
	s.compactedThisWindow = false;
	s.transitionWindowStart = 0;
}

export function currentTurnId(): string {
	return ensureState().turnId;
}

export function nextRequestSeq(): number {
	return ++ensureState().requestSeq;
}

export function recordEfficiencyCompaction(turnId: string): void {
	const s = ensureState();
	if (!s.identity) {
		return;
	}
	s.waste.recordCompaction(s.identity.work_item_id, turnId);
	s.compactedThisWindow = true;
}

export function recordEfficiencyError(
	turnId: string,
	errorSignature: string,
): number {
	const s = ensureState();
	if (!s.identity) {
		return 0;
	}
	return s.waste.recordError(s.identity.work_item_id, turnId, errorSignature);
}

export function recordEfficiencyFormatFailure(
	turnId: string,
	kind: string,
): boolean {
	const s = ensureState();
	if (!s.identity) {
		return false;
	}
	return s.waste.recordFormatFailure(s.identity.work_item_id, turnId, kind);
}

export function getTaskBudgetLedger(): TaskBudgetLedger | null {
	return ensureState().ledger;
}

export function getTurnWasteTracker(): TurnWasteTracker {
	return ensureState().waste;
}

async function appendSink(record: Record<string, unknown>): Promise<void> {
	const s = ensureState();
	if (!s.sinkPath) {
		return;
	}
	try {
		if (!dirname(s.sinkPath)) {
			return;
		}
		await mkdir(dirname(s.sinkPath), { recursive: true });
		await appendFile(s.sinkPath, `${JSON.stringify(record)}\n`);
	} catch (error) {
		logForDebugging(
			`efficiency sink append failed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

export type EfficiencyEmitRecord = {
	kind:
		| "settlement"
		| "policy_transition"
		| "verification"
		| "attempt_terminal";
	session_id: string;
	turn_id: string;
} & Record<string, unknown>;

export async function emitEfficiencyRecord(
	record: EfficiencyEmitRecord,
): Promise<void> {
	const s = ensureState();
	if (!s.identity) {
		return;
	}
	await appendSink({ ...record, ts: new Date().toISOString() });
}

// Records-only policy transitions; surfaced on the CLI output too so the
// operator sees remaining compute and WARN/DEGRADE/BREAK state changes.
export async function emitPolicyTransition(
	contextUtilization: number,
	repeatedErrorCount: number,
	hasEffectiveDiff: boolean,
	wasteRatio: number,
	limitHit: boolean,
): Promise<PolicyTransitionRecord | null> {
	const s = ensureState();
	if (!s.identity || !s.ledger) {
		return null;
	}
	const now = Date.now();
	if (now - s.transitionWindowStart > TRANSITION_WINDOW_MS) {
		s.compactedThisWindow = false;
	}
	const record = proposePolicyTransition(
		contextUtilization,
		repeatedErrorCount,
		hasEffectiveDiff,
		wasteRatio,
		limitHit,
		s.compactedThisWindow,
	);
	if (!record) {
		return null;
	}
	if (record.policy_transition === "WARN_COMPACT") {
		s.compactedThisWindow = true;
	}
	s.transitionWindowStart = now;
	console.error(
		`[efficiency] ${record.policy_transition} proposed (record-only): ${record.reason} | task=${s.identity.work_item_id} budget remaining=${s.ledger.available()}/${s.identity.balance_max_compute_tokens}`,
	);
	await emitEfficiencyRecord({
		kind: "policy_transition",
		session_id: getSessionId(),
		turn_id: s.turnId,
		...record,
	});
	return record;
}

// Budget exhaustion must produce a break report with a partial diff instead
// of a silent failure. The partial diff is a `git diff --stat` of the working
// tree at break time (metadata only, no content).
export async function emitBreakReport(reason: string): Promise<void> {
	const s = ensureState();
	if (!s.identity || !s.ledger) {
		return;
	}
	let diffStat = "";
	try {
		const { execFileNoThrow } = await import("src/utils/execFileNoThrow.js");
		const { gitExe } = await import("src/utils/git.js");
		const result = await execFileNoThrow(
			gitExe(),
			["--no-optional-locks", "diff", "--stat"],
			{ preserveOutputOnError: false },
		);
		diffStat = result.stdout.trim();
	} catch (error) {
		logForDebugging(
			`break report diff failed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	console.error(
		`[efficiency] BREAK REPORT task=${s.identity.work_item_id} reason=${reason} spent=${s.ledger.spent()}/${s.identity.balance_max_compute_tokens}\n${diffStat || "(no working-tree diff)"}`,
	);
	await emitEfficiencyRecord({
		kind: "attempt_terminal",
		session_id: getSessionId(),
		turn_id: s.turnId,
		terminal: "budget_break",
		reason,
		spent: s.ledger.spent(),
		balance: s.identity.balance_max_compute_tokens,
		partial_diff_stat: diffStat,
	});
}

// Deterministic verification evidence for eval (issue #506 scope): exit
// codes and diff state of test/verify commands, keyed to the task identity.
export async function recordVerificationOutcome(input: {
	turnCount: number;
	lastTestFailed: boolean;
	editsPendingVerification: boolean;
	exitCode?: number | null;
}): Promise<void> {
	const s = ensureState();
	if (!s.identity) {
		return;
	}
	// Deterministic eval evidence (issue #509): the raw exit code of the
	// last test/build command plus a partial-diff reference (metadata only,
	// `git diff --stat`, no content) so records replay into the same verdict.
	let diffStat = "";
	if (input.editsPendingVerification || input.lastTestFailed) {
		try {
			const { execFileNoThrow } = await import("src/utils/execFileNoThrow.js");
			const { gitExe } = await import("src/utils/git.js");
			const result = await execFileNoThrow(
				gitExe(),
				["--no-optional-locks", "diff", "--stat"],
				{ preserveOutputOnError: false },
			);
			diffStat = result.stdout.trim();
		} catch (error) {
			logForDebugging(
				`verification diff failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	await emitEfficiencyRecord({
		kind: "verification",
		session_id: getSessionId(),
		turn_id: s.turnId || `turn-${input.turnCount}`,
		last_test_failed: input.lastTestFailed,
		edits_pending_verification: input.editsPendingVerification,
		exit_code: input.exitCode ?? null,
		diff_stat: diffStat || null,
	});
}

export function settlementKeyMissingFields(
	record: Record<string, unknown>,
): string[] {
	return SETTLEMENT_KEY_FIELDS.filter((f) => !record[f]);
}

export function describeStatus(status: SettlementStatus): string {
	return status;
}

// Default efficiency records directory (~/.fusion-code/efficiency/).
export function efficiencyRecordsDir(): string {
	return join(getFusionConfigHomeDir(), "efficiency");
}
