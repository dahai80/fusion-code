// Memory probe: opt-in per-event RSS/heap timeline for the live-set
// investigation (docs/memory-optimization.md). Enabled with
// FUSION_CODE_MEMORY_PROBE=1; appends one line per query event to
// <configDir>/memory-probe.log. Off by default and zero-cost when off
// (single env check).
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { getFusionConfigHomeDir, isEnvTruthy } from "./envUtils.js";

export function memoryProbeEnabled(): boolean {
    return isEnvTruthy(process.env.FUSION_CODE_MEMORY_PROBE);
}

export function memoryProbe(eventType: string): void {
    if (!isEnvTruthy(process.env.FUSION_CODE_MEMORY_PROBE)) {
        return;
    }
    // FUSION_CODE_MEMORY_GC=1: full sync GC after each event — experiment to
    // test whether ratcheting RSS is reclaimable garbage or retained bmalloc
    // regions (see docs/memory-optimization.md).
    if (isEnvTruthy(process.env.FUSION_CODE_MEMORY_GC)) {
        Bun.gc(true);
    }
    const mem = process.memoryUsage();
    try {
        appendFileSync(
            join(getFusionConfigHomeDir(), "memory-probe.log"),
            `${new Date().toISOString()} event=${eventType} rss_mb=${(mem.rss / 1048576).toFixed(1)} heap_mb=${(mem.heapUsed / 1048576).toFixed(1)} external_mb=${(mem.external / 1048576).toFixed(1)}\n`,
        );
    } catch {
        // Probe must never break the query loop.
    }
}
