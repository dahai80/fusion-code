// Turn-boundary full GC. JSC's incremental collector does not keep up with
// per-turn allocation churn in long sessions: RSS ratchets ~0.6MB/turn
// (measured, docs/memory-optimization.md) because eden regions fill faster
// than they are reclaimed, and bmalloc keeps the regions resident. A full
// synchronous GC at the turn boundary (user is reading the response, no
// latency-sensitive work in flight) collapses the slope ~10x with a
// single-digit-ms pause. Opt out with FUSION_CODE_DISABLE_TURN_GC=1.
import { isEnvTruthy } from "./envUtils.js";

let heapSnapshotTurnCount = 0;
const HEAP_SNAPSHOT_TURNS = new Set(
	(process.env.FUSION_CODE_HEAP_SNAPSHOT_TURNS ?? "")
		.split(",")
		.map((t) => Number(t.trim()))
		.filter((t) => Number.isInteger(t) && t > 0),
);

export function maybeTurnGC(): void {
	if (isEnvTruthy(process.env.FUSION_CODE_DISABLE_TURN_GC)) {
		return;
	}
	try {
		Bun.gc(true);
	} catch {
		// Non-Bun runtimes or embedding hosts: never break the turn.
	}
	heapSnapshotTurnCount += 1;
	debugHeapSnapshot(heapSnapshotTurnCount);
}

let apiRequestCount = 0;

// Debug instrumentation (env-gated): dump a V8 heap snapshot after the Nth
// API request. FUSION_CODE_HEAP_SNAPSHOT_TURNS="3,9" +
// FUSION_CODE_HEAP_SNAPSHOT_DIR=<dir>. Used to diff growing object classes
// across turns in a long session. Remove once the leak is identified.
export function debugHeapSnapshotAtApiRequest(): void {
	apiRequestCount += 1;
	debugHeapSnapshot(apiRequestCount, "api");
}

function debugHeapSnapshot(n: number, label = "turn"): void {
	if (!HEAP_SNAPSHOT_TURNS.has(n)) {
		return;
	}
	try {
		const dir = process.env.FUSION_CODE_HEAP_SNAPSHOT_DIR ?? ".";
		const path = `${dir}/heap-${label}${n}.heapsnapshot`;
		// eslint-disable-next-line custom-rules/no-sync-fs -- debug dump
		require("node:fs").writeFileSync(
			path,
			Bun.generateHeapSnapshot("v8", "arraybuffer"),
			{ mode: 0o600 },
		);
		console.error(`[heap-snapshot] wrote ${path}`);
	} catch (err) {
		console.error(`[heap-snapshot] failed: ${String(err)}`);
	}
}
