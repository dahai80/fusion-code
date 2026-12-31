/**
 * Edit-discipline guard — deterministic nudges for the tdd / verify /
 * code-review problem-handling rules (rules 2, 3, 6), mirroring the
 * debug-process guard's approach: move model-judgment triggers into code.
 *
 * Tracks per-run state: file edits, test-ish Bash commands (with failure
 * streaks), and invoked skills. Three deterministic layers:
 * 1. Edit burst — after EDIT_THRESHOLD files with zero test signal, the next
 *    edit's tool result carries a one-shot reminder.
 * 2. Test-failure ladder — repeated test failures without a process skill
 *    escalate: reminder at TEST_FAILURE_REMIND_AT, block at
 *    TEST_FAILURE_BLOCK_AT (invoking systematic-debugging lifts the block).
 * 3. Run-end completion contract — QueryEngine appends advisory notes to the
 *    final result for unmet review/verify obligations.
 * All counters reset per run via clearEditDiscipline() — call it at run start.
 */

const EDIT_THRESHOLD = 4;
const TEST_FAILURE_REMIND_AT = 3;
const TEST_FAILURE_BLOCK_AT = 5;

let fileEdits = 0;
let testsRun = false;
let testFilesTouched = false;
let processSkillInvoked = false;
let reviewSkillInvoked = false;
let reminded = false;
let testFailures = 0;

const TEST_COMMAND_PATTERN =
	/\b(bun\s+test|vitest|jest|pytest|cargo\s+test|go\s+test|make\s+test|npm\s+(run\s+)?test|yarn\s+test|bun\s+run\s+test|unittest)\b/;

const TEST_FILE_PATTERN =
	/(\.test\.|\.spec\.|_test\.|_spec\.|__tests__[/\\]|(^|\/)tests?[/\\])/;

function normalized(name: string): string {
	return name.trim().replace(/^\//, "").toLowerCase();
}

/**
 * Bash tool reports every command with its exit code. Test-like commands
 * count as test signal; a failing one advances the failure ladder and may
 * return a discipline action (reminder or block) for the error result.
 */
export function noteCommand(
	command: string,
	exitCode: number,
): { reminder?: string; shouldBlock?: boolean } | null {
	if (!TEST_COMMAND_PATTERN.test(command)) return null;
	testsRun = true;
	if (exitCode === 0) {
		testFailures = 0;
		return null;
	}
	if (processSkillInvoked) {
		testFailures = 0;
		return null;
	}
	testFailures += 1;
	if (testFailures >= TEST_FAILURE_BLOCK_AT) {
		return {
			shouldBlock: true,
			reminder: `Test-discipline block: this test command has failed ${testFailures} times this run without the systematic-debugging skill being invoked. The command was not retried past this point. Invoke the systematic-debugging skill on the failure (root cause before the next fix attempt), then re-run the tests — invoking the skill lifts the block.`,
		};
	}
	if (testFailures >= TEST_FAILURE_REMIND_AT) {
		return {
			reminder: `Test-discipline reminder: tests have failed ${testFailures} times this run and no process skill has been invoked. Classify the failure first — legitimate behavior change, brittle test, or real bug — and never weaken the test to make it pass. Problem-handling rule 2 applies: invoke the systematic-debugging skill and find the root cause before the next fix-and-rerun cycle.`,
		};
	}
	return null;
}

/** Skill tool reports every invocation; process skills satisfy rules 2/3. */
export function noteSkillInvokedForDiscipline(skillName: string): void {
	const n = normalized(skillName);
	if (/(^|:)(tdd|verify|verify-complete|systematic-debugging)$/.test(n)) {
		processSkillInvoked = true;
		// A process skill invocation lifts the failure ladder: the model has
		// adopted the discipline the ladder exists to force.
		testFailures = 0;
	}
	if (/(^|:)code-review$/.test(n)) {
		reviewSkillInvoked = true;
	}
}

/**
 * Records a file edit and returns the discipline reminder once, when
 * EDIT_THRESHOLD files have been edited with no test signal anywhere in
 * the run. Returns null on every subsequent edit.
 */
export function checkEditDiscipline(filePath: string): string | null {
	fileEdits += 1;
	if (TEST_FILE_PATTERN.test(filePath)) {
		testFilesTouched = true;
	}
	if (reminded || fileEdits < EDIT_THRESHOLD) return null;
	if (testsRun || testFilesTouched || processSkillInvoked) return null;
	reminded = true;
	return [
		`Edit-discipline reminder: ${fileEdits} files edited this run and no test has run, no test file was touched, and no process skill was invoked.`,
		"Problem-handling rules 2 and 3 apply: if this is a fix or a feature, invoke the tdd skill (failing test before implementation); before reporting done, invoke verify and attach the real check output as evidence.",
		"Run the tests now.",
	].join(" ");
}

/**
 * Run-end completion-contract report: advisory notes for every obligation
 * the run left unmet (rule 6 review, rule 3 verify evidence). Empty when
 * the run was trivial or discharged its obligations.
 */
export function completionContractFindings(): string[] {
	const findings: string[] = [];
	if (fileEdits < EDIT_THRESHOLD) return findings;
	if (!reviewSkillInvoked) {
		findings.push(
			"[completion-contract] This run edited 4+ files but never invoked the code-review skill. Before treating this task as done, invoke the code-review skill on the diff, fix every finding it reports, and re-run the affected checks.",
		);
	}
	if (!testsRun && !testFilesTouched && !processSkillInvoked) {
		findings.push(
			"[completion-contract] This run edited 4+ files without running any test or invoking a verification skill. Before treating this task as done, run the relevant test suite and attach the real output as evidence (rule 3).",
		);
	}
	return findings;
}

/** Per-run reset — call at run start. */
export function clearEditDiscipline(): void {
	fileEdits = 0;
	testsRun = false;
	testFilesTouched = false;
	processSkillInvoked = false;
	reviewSkillInvoked = false;
	reminded = false;
	testFailures = 0;
}
