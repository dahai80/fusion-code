import { beforeEach, describe, expect, test } from "bun:test";

// insight-0902 E1: SessionEnd auto-collect gate + fail-open.
// isTrajectoryAutoCollectEnabled reads FUSION_CODE_TRAJECTORY_AUTOCOLLECT.
// autoCollectTrajectoryOnSessionEnd: gate-off → no collect; gate-on → collect
// called with DEFAULT source/dest/product; collect throw → fail-open (no throw).

// NOTE on strategy: bun's mock.module registry is process-global and shared
// across ALL test files with NO working restore (factory re-registration and
// mock.restore() both verified ineffective in bun 1.4.5). Mocking collector.js
// here leaked into trajectory.test.ts (7 failures). The service now takes the
// collector + test-env guard as injectable params instead — no module mocking.

const ENV_KEY = "FUSION_CODE_TRAJECTORY_AUTOCOLLECT";

const { isTrajectoryAutoCollectEnabled, autoCollectTrajectoryOnSessionEnd } =
	await import("../../services/trajectory/index.js");

const { DEFAULT_SOURCE_DIR, DEFAULT_DEST_DIR } = await import(
	"../../services/trajectory/index.js"
);

// Spy collector — records calls, returns a minimal valid manifest.
let collectCalls: Array<{
	sourceDir: string;
	destDir: string;
	product?: string;
}> = [];
let collectShouldThrow = false;
const spyCollect = async (opts: {
	sourceDir: string;
	destDir: string;
	product?: string;
}) => {
	collectCalls.push(opts);
	if (collectShouldThrow) {
		throw new Error("simulated collect failure");
	}
	return {
		version: 1,
		generatedAt: "2026-09-02T00:00:00.000Z",
		destDir: opts.destDir,
		sessions: [],
		totals: {
			sessions: 0,
			steps: 0,
			toolUse: 0,
			toolError: 0,
			positive: 0,
			selfCorrection: 0,
		},
	};
};

describe("insight-0902 E1 — SessionEnd trajectory auto-collect", () => {
	beforeEach(() => {
		delete process.env[ENV_KEY];
		collectCalls = [];
		collectShouldThrow = false;
	});

	test("gate off (env unset) → enabled false, no collect", async () => {
		expect(isTrajectoryAutoCollectEnabled()).toBe(false);
		await autoCollectTrajectoryOnSessionEnd(spyCollect, { testEnv: false });
		expect(collectCalls).toHaveLength(0);
	});

	test("gate on (env=1) → enabled true, collect called with default dirs + product", async () => {
		process.env[ENV_KEY] = "1";
		expect(isTrajectoryAutoCollectEnabled()).toBe(true);
		await autoCollectTrajectoryOnSessionEnd(spyCollect, { testEnv: false });
		expect(collectCalls).toHaveLength(1);
		expect(collectCalls[0]).toEqual({
			sourceDir: DEFAULT_SOURCE_DIR,
			destDir: DEFAULT_DEST_DIR,
			product: "fusion-code",
		});
	});

	test("collect throws → fail-open (no throw escapes)", async () => {
		process.env[ENV_KEY] = "1";
		collectShouldThrow = true;
		// Must NOT throw — shutdown must not block on collect failure.
		await expect(
			autoCollectTrajectoryOnSessionEnd(spyCollect, { testEnv: false }),
		).resolves.toBeUndefined();
		expect(collectCalls).toHaveLength(1);
	});

	test("test env → collect skipped even when gate on (production guard)", async () => {
		process.env[ENV_KEY] = "1";
		await autoCollectTrajectoryOnSessionEnd(spyCollect, { testEnv: true });
		expect(collectCalls).toHaveLength(0);
	});

	test("gate on with truthy variant 'true' → enabled", () => {
		process.env[ENV_KEY] = "true";
		expect(isTrajectoryAutoCollectEnabled()).toBe(true);
	});

	test("gate with non-truthy '0' → disabled (not a soft-truthy match)", () => {
		process.env[ENV_KEY] = "0";
		expect(isTrajectoryAutoCollectEnabled()).toBe(false);
	});
});
