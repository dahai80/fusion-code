/**
 * Debug-process guard — deterministic trigger for systematic debugging.
 *
 * The system prompt tells the model to invoke systematic-debugging on any
 * failure, but small models skip process rules under task pressure. This
 * guard moves the trigger into code: when the same command fails with a
 * nonzero exit 2 times in a row, the 4-phase debugging process is appended
 * to the tool result, so the process reaches the model at exactly the moment
 * it is about to retry blind. Non-blocking — it nudges, never stops.
 */

const FAIL_THRESHOLD = 2;
const MAX_TRACKED = 20;

interface FailRecord {
    command: string;
    timestamp: number;
}

const recentFailures: FailRecord[] = [];

/** Normalize whitespace so `bun test foo` and `bun test  foo` count as one. */
function normalize(command: string): string {
    return command.trim().replace(/\s+/g, " ");
}

/**
 * Records a failing command and returns the debugging-process reminder once
 * the repeat threshold is hit. Returns null for successes (clears the
 * command's record — a fix landed) and below-threshold repeats.
 */
export function checkDebugTrigger(
    command: string,
    exitCode: number,
): string | null {
    const now = Date.now();
    while (
        recentFailures.length > 0 &&
        now - recentFailures[0].timestamp > 300000
    ) {
        recentFailures.shift();
    }

    const key = normalize(command);
    if (exitCode === 0) {
        // Success — the command no longer fails, forget its history.
        for (let i = recentFailures.length - 1; i >= 0; i--) {
            if (recentFailures[i].command === key) recentFailures.splice(i, 1);
        }
        return null;
    }

    const priorFails = recentFailures.filter((f) => f.command === key).length;
    recentFailures.push({ command: key, timestamp: now });
    if (recentFailures.length > MAX_TRACKED) recentFailures.shift();

    if (priorFails + 1 < FAIL_THRESHOLD) return null;

    return [
        `This command has failed ${priorFails + 1} times in a row. Stop retrying the same approach — apply systematic debugging before the next attempt:`,
        "1. REPRODUCE — confirm the exact failure and the smallest input that triggers it.",
        "2. ISOLATE — read the failing code path and the full error; form ONE hypothesis about the root cause.",
        "3. FIX — change the cause, not the symptom. One change at a time.",
        "4. VERIFY — re-run this command plus any related tests; all green or back to step 2.",
        "The systematic-debugging skill (Skill tool) has the full process.",
    ].join("\n");
}

/** Clears tracked failures (new conversation round, /clear, new run). */
export function clearDebugTriggerHistory(): void {
    recentFailures.length = 0;
}
