import { afterEach, beforeEach, describe, expect, test } from "bun:test";

describe("renderProbe", () => {
	const ORIGINAL_ENV = process.env.FUSION_CODE_RENDER_PROBE;

	afterEach(() => {
		if (ORIGINAL_ENV === undefined) {
			delete process.env.FUSION_CODE_RENDER_PROBE;
		} else {
			process.env.FUSION_CODE_RENDER_PROBE = ORIGINAL_ENV;
		}
	});

	test("disabled when env var is not 1", async () => {
		delete process.env.FUSION_CODE_RENDER_PROBE;
		const mod = await import("../../src/ink/renderProbe.js");
		expect(mod.isRenderProbeEnabled()).toBe(false);
	});

	test("enabled when env var is 1", async () => {
		process.env.FUSION_CODE_RENDER_PROBE = "1";
		const mod = await import("../../src/ink/renderProbe.js");
		expect(mod.isRenderProbeEnabled()).toBe(true);
	});

	test("recordFrame emits one line per 5s window with rate and cost", async () => {
		process.env.FUSION_CODE_RENDER_PROBE = "1";
		const mod = await import("../../src/ink/renderProbe.js");
		mod.resetProbe();
		const captured: string[] = [];
		const originalWrite = process.stderr.write.bind(process.stderr);
		process.stderr.write = ((chunk: string) => {
			captured.push(chunk);
			return true;
		}) as typeof process.stderr.write;
		try {
			let t = 0;
			for (let i = 0; i < 102; i++) {
				t += 50;
				mod.recordFrame(t, 2);
			}
			process.stderr.write = originalWrite;
		} catch (e) {
			process.stderr.write = originalWrite;
			throw e;
		}
		expect(captured).toHaveLength(1);
		expect(captured[0]).toMatch(/renders\/s/);
		expect(captured[0]).toContain("avg=2.0ms");
		expect(captured[0]).toContain("avg=2.0ms");
		expect(captured[0]).toContain("max=2.0ms");
	});

	test("recordFrame with phase costs emits commit and yoga averages", async () => {
		process.env.FUSION_CODE_RENDER_PROBE = "1";
		const mod = await import("../../src/ink/renderProbe.js");
		mod.resetProbe();
		const captured: string[] = [];
		const originalWrite = process.stderr.write.bind(process.stderr);
		process.stderr.write = ((chunk: string) => {
			captured.push(chunk);
			return true;
		}) as typeof process.stderr.write;
		try {
			let t = 0;
			for (let i = 0; i < 102; i++) {
				t += 50;
				mod.recordFrame(t, 1, 3, 5);
			}
			process.stderr.write = originalWrite;
		} catch (e) {
			process.stderr.write = originalWrite;
			throw e;
		}
		expect(captured).toHaveLength(1);
		expect(captured[0]).toContain("commit=3.0ms");
		expect(captured[0]).toContain("yoga=5.0ms");
	});

	test("no emission when no frames recorded", async () => {
		process.env.FUSION_CODE_RENDER_PROBE = "1";
		const mod = await import("../../src/ink/renderProbe.js");
		mod.resetProbe();
		const captured: string[] = [];
		const originalWrite = process.stderr.write.bind(process.stderr);
		process.stderr.write = ((chunk: string) => {
			captured.push(chunk);
			return true;
		}) as typeof process.stderr.write;
		try {
			mod.recordFrame(10000, 1);
			process.stderr.write = originalWrite;
		} catch (e) {
			process.stderr.write = originalWrite;
			throw e;
		}
		expect(captured).toHaveLength(0);
		mod.resetProbe();
	});
});
