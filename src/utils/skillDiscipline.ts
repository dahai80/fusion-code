/**
 * Edit-discipline guard — deterministic nudges for the tdd / verify /
 * code-review problem-handling rules (rules 2, 3, 6), mirroring the
 * debug-process guard's approach: move model-judgment triggers into code.
 *
 * Tracks per-run state: file edits, test-ish Bash commands, and invoked
 * skills. When enough files have been edited with zero test signal, the
 * next successful edit's tool result carries a reminder. All counters
 * reset per run via clearEditDiscipline().
 */

const EDIT_THRESHOLD = 4;

let fileEdits = 0;
let testsRun = false;
let testFilesTouched = false;
let processSkillInvoked = false;
let reviewSkillInvoked = false;
let reminded = false;

const TEST_COMMAND_PATTERN =
	/\b(bun\s+test|vitest|jest|pytest|cargo\s+test|go\s+test|make\s+test|npm\s+(run\s+)?test|yarn\s+test|bun\s+run\s+test|unittest)\b/;

const TEST_FILE_PATTERN = /(\.test\.|\.spec\.|_test\.|_spec\.|__tests__[/\\]|(^|\/)tests?[/\\])/;

function normalized(name: string): string {
	return name.trim().replace(/^\//, "").toLowerCase();
}

/** Bash tool reports every command; test-like commands count as test signal. */
export function noteCommand(command: string): void {
	if (TEST_COMMAND_PATTERN.test(command)) {
		testsRun = true;
	}
}

/** Skill tool reports every invocation; process skills satisfy rules 2/3. */
export function noteSkillInvokedForDiscipline(skillName: string): void {
	const n = normalized(skillName);
	if (/(^|:)(tdd|verify|verify-complete|systematic-debugging)$/.test(n)) {
		processSkillInvoked = true;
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
 * Run-end completion-contract check: nonzero when the run edited enough
 * files to be non-trivial but never invoked the code-review skill (rule 6).
 */
export function reviewContractUnmet(): boolean {
	return fileEdits >= EDIT_THRESHOLD && !reviewSkillInvoked;
}

/** Per-run reset — call at run start. */
export function clearEditDiscipline(): void {
	fileEdits = 0;
	testsRun = false;
	testFilesTouched = false;
	processSkillInvoked = false;
	reviewSkillInvoked = false;
	reminded = false;
}
