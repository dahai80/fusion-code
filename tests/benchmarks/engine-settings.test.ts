import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	loadEngineKey,
	runHarness,
} from "../../benchmarks/harness-gain/run.ts";

describe("harness engine configuration", () => {
	let home: string;
	let previousHome: string | undefined;
	let previousKey: string | undefined;
	let previousPath: string | undefined;
	let previousMaxDuration: string | undefined;

	beforeEach(() => {
		previousHome = process.env.HOME;
		previousKey = process.env.FUSION_ENGINE_KEY;
		previousPath = process.env.PATH;
		previousMaxDuration = process.env.BENCH_MAX_DURATION_S;
		home = mkdtempSync(join(tmpdir(), "harness-engine-settings-"));
		process.env.HOME = home;
		delete process.env.FUSION_ENGINE_KEY;
	});

	afterEach(() => {
		if (previousHome === undefined) delete process.env.HOME;
		else process.env.HOME = previousHome;
		if (previousKey === undefined) delete process.env.FUSION_ENGINE_KEY;
		else process.env.FUSION_ENGINE_KEY = previousKey;
		if (previousPath === undefined) delete process.env.PATH;
		else process.env.PATH = previousPath;
		if (previousMaxDuration === undefined) delete process.env.BENCH_MAX_DURATION_S;
		else process.env.BENCH_MAX_DURATION_S = previousMaxDuration;
		rmSync(home, { recursive: true, force: true });
	});

	function writeSettings(settings: unknown): void {
		mkdirSync(join(home, ".fusion-mlx"), { recursive: true });
		writeFileSync(
			join(home, ".fusion-mlx", "settings.json"),
			JSON.stringify(settings),
		);
	}

	it("reads the current top-level engine API key", () => {
		writeSettings({ api_key: "current-engine-key" });
		expect(loadEngineKey()).toBe("current-engine-key");
	});

	it("retains the legacy nested key as fallback", () => {
		writeSettings({ auth: { api_key: "legacy-engine-key" } });
		expect(loadEngineKey()).toBe("legacy-engine-key");
	});

	it("does not fall back to the legacy path when both keys exist", () => {
		writeSettings({
			api_key: "current-engine-key",
			auth: { api_key: "legacy-engine-key" },
		});
		expect(loadEngineKey()).toBe("current-engine-key");
	});

	it("prefers an explicit environment key", () => {
		writeSettings({ api_key: "settings-engine-key" });
		process.env.FUSION_ENGINE_KEY = "environment-engine-key";
		expect(loadEngineKey()).toBe("environment-engine-key");
	});

	it("preserves a nonzero harness process exit", async () => {
		const workdir = mkdtempSync(join(tmpdir(), "harness-exit-"));
		try {
			const bin = join(workdir, "bin");
			mkdirSync(bin);
			const opencode = join(bin, "opencode");
			writeFileSync(opencode, "#!/bin/sh\nexit 7\n");
			chmodSync(opencode, 0o755);
			process.env.PATH = `${bin}:${process.env.PATH ?? ""}`;
			const run = await runHarness(
				"opencode",
				"ignored",
				workdir,
				2,
				join(workdir, "task.log"),
			);
			expect(run.exitCode).toBe(7);
		} finally {
			rmSync(workdir, { recursive: true, force: true });
		}
	});

	it("preserves stream model identity and execution outcome", async () => {
		const workdir = mkdtempSync(join(tmpdir(), "harness-stream-"));
		try {
			const bin = join(workdir, "bin");
			mkdirSync(bin);
			const opencode = join(bin, "opencode");
			writeFileSync(
				opencode,
				"#!/bin/sh\n" +
					"printf '%s\\n' '{\"type\":\"result\",\"subtype\":\"error_max_turns\",\"is_error\":true,\"modelUsage\":{\"other-model\":{\"inputTokens\":100}}}'\n",
			);
			chmodSync(opencode, 0o755);
			process.env.PATH = `${bin}:${process.env.PATH ?? ""}`;
			const run = await runHarness(
				"opencode",
				"ignored",
				workdir,
				2,
				join(workdir, "task.log"),
			);
			expect(run.modelUsage).toEqual({ "other-model": { inputTokens: 100 } });
			expect(run.executionOutcome).toEqual({
				isError: true,
				subtype: "error_max_turns",
			});
		} finally {
			rmSync(workdir, { recursive: true, force: true });
		}
	});

	it("rejects hook stderr merged into stream-json stdout", async () => {
		const workdir = mkdtempSync(join(tmpdir(), "harness-stream-corrupt-"));
		try {
			const bin = join(workdir, "bin");
			mkdirSync(bin);
			const opencode = join(bin, "opencode");
			writeFileSync(
				opencode,
				"#!/bin/sh\n" +
					"printf '%s\\n' '{\"type\":\"result\",\"subtype\":\"error_max_turns\",\"is_error\":true,\"modelUsage\":{\"test-model\":{\"inputTokens\":12}}}'\n" +
					"printf '%s\\n' 'SessionEnd hook failed: node: command not found'\n" +
					"exit 1\n",
			);
			chmodSync(opencode, 0o755);
			process.env.PATH = `${bin}:${process.env.PATH ?? ""}`;
			await expect(runHarness(
				"opencode",
				"ignored",
				workdir,
				2,
				join(workdir, "task.log"),
			)).rejects.toThrow("malformed stream-json line 2");
			const log = readFileSync(join(workdir, "task.log"), "utf8");
			expect(log).toContain("SessionEnd hook failed");
		} finally {
			rmSync(workdir, { recursive: true, force: true });
		}
	});

	it("allows a bounded CLI result to finish after startup and tool shutdown", async () => {
		const workdir = mkdtempSync(join(tmpdir(), "harness-deadline-grace-"));
		try {
			const bin = join(workdir, "bin");
			mkdirSync(bin);
			const opencode = join(bin, "opencode");
			writeFileSync(
				opencode,
				"#!/bin/sh\n" +
					"sleep 1.5\n" +
					"printf '%s\\n' '{\"type\":\"result\",\"subtype\":\"error_max_duration\",\"is_error\":true,\"usage\":{\"input_tokens\":12,\"output_tokens\":4},\"modelUsage\":{\"test-model\":{\"inputTokens\":12,\"outputTokens\":4}}}'\n" +
					"exit 1\n",
			);
			chmodSync(opencode, 0o755);
			process.env.PATH = `${bin}:${process.env.PATH ?? ""}`;
			process.env.BENCH_MAX_DURATION_S = "1";
			const run = await runHarness(
				"opencode",
				"ignored",
				workdir,
				1,
				join(workdir, "task.log"),
			);
			expect(run.timedOut).toBe(false);
			expect(run.exitCode).toBe(1);
			const log = readFileSync(join(workdir, "task.log"), "utf8");
			expect(log).toContain('"input_tokens":12');
			expect(log).toContain('"output_tokens":4');
			expect(run.executionOutcome).toEqual({
				isError: true,
				subtype: "error_max_duration",
			});
		} finally {
			rmSync(workdir, { recursive: true, force: true });
		}
	});

	it("pins auxiliary MLX clients to the selected benchmark model", () => {
		const runner = readFileSync(
			new URL("../../benchmarks/harness-gain/run.ts", import.meta.url),
			"utf8",
		);
		const fusionCodeEnv = runner.slice(
			runner.indexOf("FUSION_MLX_ENABLED"),
			runner.indexOf("} else if (harness =="),
		);
		expect(fusionCodeEnv).toContain(
			"FUSION_MLX_MODEL: process.env.BENCH_MODEL",
		);
	});
});
