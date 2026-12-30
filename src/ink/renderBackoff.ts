import { FRAME_INTERVAL_MS } from "./constants.js";

// Adaptive render backoff: bounds idle-CPU burn from animation clocks.
//
// Measured on live trees (fleet-ops, 2026-12-30): pending-request state
// drives 17-19 renders/s via the 50ms spinner/shimmer clocks, and a large
// transcript costs 7-15ms per renderer pass (max 88ms). 19/s x 15ms is a
// quarter of a core per instance. Small trees are cheap (0.1-0.3ms), so
// normal 16ms cadence is unaffected; only expensive frames back off.
//
// The interval targets ~10% of one core for the render pipeline:
// interval = clamp(rendererMs / 0.1, floor, cap). Cheap frames get the
// normal frame interval; a 15ms tree gets 150ms (~6.7 renders/s).

const EXPENSIVE_RENDER_MS = 2;
export const RENDER_CPU_BUDGET = 0.1;
export const MAX_RENDER_INTERVAL_MS = 300;

export function nextRenderIntervalMs(rendererMs: number): number {
    if (rendererMs <= EXPENSIVE_RENDER_MS) {
        return FRAME_INTERVAL_MS;
    }
    const target = rendererMs / RENDER_CPU_BUDGET;
    return Math.min(Math.max(target, FRAME_INTERVAL_MS), MAX_RENDER_INTERVAL_MS);
}
