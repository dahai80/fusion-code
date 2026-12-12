// Efficiency wiring for the query-loop call sites (issue #506/#512): the
// verify-before-report block extracted so tests execute the real call-site
// code instead of a copy. No-op when attribution is off.

import {
	editsAfterLastTest,
	lastTestExitCode,
} from "../../utils/queryHelpers.js";
import {
	isEfficiencyActive,
	recordEfficiencyError,
	recordVerificationOutcome,
} from "./identity.js";

export async function recordTurnVerificationEvidence(input: {
	messages: readonly unknown[];
	turnCount: number;
	lastTestFailed: boolean;
}): Promise<void> {
	if (!isEfficiencyActive()) {
		return;
	}
	if (input.lastTestFailed) {
		recordEfficiencyError(`turn-${input.turnCount}`, "test_failed");
	}
	await recordVerificationOutcome({
		turnCount: input.turnCount,
		lastTestFailed: input.lastTestFailed,
		editsPendingVerification: editsAfterLastTest(input.messages),
		exitCode: lastTestExitCode(input.messages),
	});
}
