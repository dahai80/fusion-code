/**
 * Debug-process guard — deterministic trigger + block for systematic
 * debugging.
 *
 * The system prompt tells the model to invoke systematic-debugging on any
 * failure, but small models skip process rules under task pressure. This
 * guard moves the trigger into code:
 *
 * - 1st failure: nothing.
 * - 2nd identical failure: the 4-phase debugging process is prepended to
 *   the error result (nudge, not blocking).
 * - 3rd+ identical failure: the retry is BLOCKED — the model must invoke
 *   the systematic-debugging skill before it may run this command again.
 *   Invoking the skill (markSkillInvoked) lifts the block.
 *
 * Failing commands leave via ShellError, so both the reminder and the
 * block message ride that path.
 */

const FAIL_THRESHOLD = 2;
const BLOCK_THRESHOLD = 3;
const MAX_TRACKED = 20;
const EVICTION_MS = 300000;

const DEBUG_SKILL_NAME = "systematic-debugging";

interface FailRecord {
	command: string;
	timestamp: number;
}

const recentFailures: FailRecord[] = [];

/** Normalize whitespace so `bun test foo` and `bun test  foo` count as one. */
function normalize(command: string): string {
	return command.trim().replace(/\s+/g, " ");
}

function debugReminder(failCount: number): string {
	return [
		`This command has failed ${failCount} times in a row. Stop retrying the same approach — apply systematic debugging before the next attempt:`,
		"1. REPRODUCE — confirm the exact failure and the smallest input that triggers it.",
		"2. ISOLATE — read the failing code path and the full error; form ONE hypothesis about the root cause.",
		"3. FIX — change the cause, not the symptom. One change at a time.",
		"4. VERIFY — re-run this command plus any related tests; all green or back to step 2.",
		`The ${DEBUG_SKILL_NAME} skill (Skill tool) has the full process.`,
	].join("\n");
}

function blockMessage(failCount: number): string {
	return [
		`BLOCKED: this command has failed ${failCount} times in a row. Retrying the same approach is disabled until you run systematic debugging.`,
		`Invoke the ${DEBUG_SKILL_NAME} skill (Skill tool, skill: "${DEBUG_SKILL_NAME}") and follow its process: reproduce, isolate the root cause, fix, verify. This block lifts once the skill has been invoked.`,
		"Do NOT re-run this command, and do not run variations of it, until the skill has been invoked.",
	].join("\n");
}

/**
 * Records a failing command and returns whether to nudge and/or block.
 * Successes clear the command's record (a fix landed) and return null
 * reminder + no block.
 */
export function checkDebugTrigger(
	command: string,
	exitCode: number,
): { reminder: string | null; shouldBlock: boolean } {
	const now = Date.now();
	while (
		recentFailures.length > 0 &&
		now - recentFailures[0].timestamp > EVICTION_MS
	) {
		recentFailures.shift();
	}

	const key = normalize(command);
	if (exitCode === 0) {
		// Success — the command no longer fails, forget its history.
		for (let i = recentFailures.length - 1; i >= 0; i--) {
			if (recentFailures[i].command === key) recentFailures.splice(i, 1);
		}
		return { reminder: null, shouldBlock: false };
	}

	const priorFails = recentFailures.filter((f) => f.command === key).length;
	recentFailures.push({ command: key, timestamp: now });
	if (recentFailures.length > MAX_TRACKED) recentFailures.shift();

	const failCount = priorFails + 1;
	if (failCount < FAIL_THRESHOLD) {
		return { reminder: null, shouldBlock: false };
	}
	if (failCount < BLOCK_THRESHOLD) {
		return { reminder: debugReminder(failCount), shouldBlock: false };
	}
	return { reminder: blockMessage(failCount), shouldBlock: true };
}

/**
 * Records that the model invoked a skill. Invoking systematic-debugging
 * lifts any active debug block — the model has entered the process the
 * block demanded.
 */
export function markSkillInvoked(skillName: string): void {
	const name = skillName.trim().replace(/^\//, "");
	// Match namespaced forms too (e.g. "superpowers:systematic-debugging").
	if (
		name === DEBUG_SKILL_NAME ||
		name.endsWith(`:${DEBUG_SKILL_NAME}`) ||
		name.replace(/_/g, "-") === DEBUG_SKILL_NAME
	) {
		recentFailures.length = 0;
	}
}

/** Clears tracked failures (new conversation round, /clear, new run). */
export function clearDebugTriggerHistory(): void {
	recentFailures.length = 0;
}
