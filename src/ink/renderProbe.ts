import { performance } from "node:perf_hooks";

// Idle-CPU diagnostic: counts Ink frames and renderer cost so a burning
// instance can be told apart between "many tiny renders" (state churn from
// a stray ticker) and "few expensive renders" (big-tree reconciliation).
// Enabled with FUSION_CODE_RENDER_PROBE=1; emits one stderr line per window.

const WINDOW_MS = 5000;

export type RenderProbe = {
	frames: number;
	totalMs: number;
	maxMs: number;
	windowStart: number;
};

const probe: RenderProbe = {
	frames: 0,
	totalMs: 0,
	maxMs: 0,
	windowStart: 0,
};

// Per-phase cost accumulators (commit = React mutation span, yoga = layout).
let totalCommitMs = 0;
let totalYogaMs = 0;

export function isRenderProbeEnabled(): boolean {
	return process.env.FUSION_CODE_RENDER_PROBE === "1";
}

export function recordFrame(
	now: number,
	rendererMs: number,
	commitMs = 0,
	yogaMs = 0,
): void {
	if (probe.windowStart === 0) {
		probe.windowStart = now;
	}
	probe.frames += 1;
	probe.totalMs += rendererMs;
	totalCommitMs += commitMs;
	totalYogaMs += yogaMs;
	if (rendererMs > probe.maxMs) {
		probe.maxMs = rendererMs;
	}
	if (now - probe.windowStart >= WINDOW_MS && probe.frames > 0) {
		const secs = (now - probe.windowStart) / 1000;
		const rate = (probe.frames / secs).toFixed(1);
		const avg = (probe.totalMs / probe.frames).toFixed(1);
		const commitAvg = (totalCommitMs / probe.frames).toFixed(1);
		const yogaAvg = (totalYogaMs / probe.frames).toFixed(1);
		process.stderr.write(
			`[render-probe] ${rate} renders/s avg=${avg}ms max=${probe.maxMs.toFixed(1)}ms commit=${commitAvg}ms yoga=${yogaAvg}ms over ${secs.toFixed(1)}s\n`,
		);
		probe.frames = 0;
		probe.totalMs = 0;
		probe.maxMs = 0;
		totalCommitMs = 0;
		totalYogaMs = 0;
		probe.windowStart = now;
	}
}

export function getProbeSnapshot(
	now: number,
): RenderProbe & { ratePerSec: number } {
	const secs = probe.windowStart === 0 ? 0 : (now - probe.windowStart) / 1000;
	return {
		frames: probe.frames,
		totalMs: probe.totalMs,
		maxMs: probe.maxMs,
		windowStart: probe.windowStart,
		ratePerSec: secs > 0 ? probe.frames / secs : 0,
	};
}

export function resetProbe(): void {
	probe.frames = 0;
	probe.totalMs = 0;
	probe.maxMs = 0;
	probe.windowStart = 0;
}

export const RENDER_PROBE_WINDOW_MS = WINDOW_MS;
export const _now = performance.now;
