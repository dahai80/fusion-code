// Test-only bridge for identity.ts internals — keeps the env-gated singleton
// state out of unit tests while the parse/key logic stays in one place.

import { EfficiencyContractError, SETTLEMENT_KEY_FIELDS } from "./contract.js";

export type TaskIdentity = {
	tenant: string;
	work_item_id: string;
	attempt_id: string;
	entry_role: string;
	executor_role: string;
	balance_max_compute_tokens: number;
};

// Same parse contract as identity.ts parseIdentity: undefined = feature
// off (null); missing tenant/work_item_id = loud contract failure.
export function parseIdentityForTest(
	raw: string | undefined,
): TaskIdentity | null {
	if (raw === undefined) {
		return null;
	}
	let obj: Record<string, unknown>;
	try {
		obj = JSON.parse(raw) as Record<string, unknown>;
	} catch (error) {
		throw error instanceof Error ? error : new Error(String(error));
	}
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
}

export function settlementKeyMissingFieldsForTest(
	record: Record<string, unknown>,
): string[] {
	return SETTLEMENT_KEY_FIELDS.filter((f) => !record[f]);
}
