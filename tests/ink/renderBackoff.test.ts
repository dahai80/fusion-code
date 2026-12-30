import { describe, expect, test } from "bun:test";
import {
    MAX_RENDER_INTERVAL_MS,
    nextRenderIntervalMs,
} from "../../src/ink/renderBackoff";

describe("nextRenderIntervalMs", () => {
    test("cheap frames keep the normal frame interval", () => {
        expect(nextRenderIntervalMs(0.1)).toBe(16);
        expect(nextRenderIntervalMs(2)).toBe(16);
    });

    test("expensive frames back off to hit the CPU budget", () => {
        // 15ms tree: interval 150ms -> ~6.7 renders/s -> ~10% core
        expect(nextRenderIntervalMs(15)).toBe(150);
        // 8ms tree: interval 80ms -> 12.5 renders/s -> ~10% core
        expect(nextRenderIntervalMs(8)).toBe(80);
    });

    test("interval is capped and never below the frame interval", () => {
        expect(nextRenderIntervalMs(5000)).toBe(MAX_RENDER_INTERVAL_MS);
        expect(nextRenderIntervalMs(2.1)).toBeGreaterThanOrEqual(16);
    });
});
