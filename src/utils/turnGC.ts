// Turn-boundary full GC. JSC's incremental collector does not keep up with
// per-turn allocation churn in long sessions: RSS ratchets ~0.6MB/turn
// (measured, docs/memory-optimization.md) because eden regions fill faster
// than they are reclaimed, and bmalloc keeps the regions resident. A full
// synchronous GC at the turn boundary (user is reading the response, no
// latency-sensitive work in flight) collapses the slope ~10x with a
// single-digit-ms pause. Opt out with FUSION_CODE_DISABLE_TURN_GC=1.
import { isEnvTruthy } from "./envUtils.js";

export function maybeTurnGC(): void {
    if (isEnvTruthy(process.env.FUSION_CODE_DISABLE_TURN_GC)) {
        return;
    }
    try {
        Bun.gc(true);
    } catch {
        // Non-Bun runtimes or embedding hosts: never break the turn.
    }
}
