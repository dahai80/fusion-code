import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SUITE = join(
    import.meta.dir,
    "..",
    "..",
    "benchmarks",
    "harness-gain",
    "tasks.json",
);

describe("harness-gain suite protocol", () => {
    test("per-task cap is 900s for the 256k era", () => {
        const suite = JSON.parse(readFileSync(SUITE, "utf8"));
        // Report #7 (2026-11-28-r7): at the 256k window the 600s cap —
        // calibrated in the 32k era — decided ~1/3 of tasks. Resume@900
        // retest: T05 resolved at 759.6s (first ever), T07 failed at
        // 785.1s cumulative. 900s converts T05 (18/20 -> 19/20) while
        // still bounding the suite; do not lower without re-running the
        // cap-bound set.
        expect(suite.protocol.timeoutSeconds).toBe(900);
    });
});
