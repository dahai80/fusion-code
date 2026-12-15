import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadEngineKey } from "../../benchmarks/harness-gain/run.ts";

describe("harness engine configuration", () => {
	let home: string;
	let previousHome: string | undefined;
	let previousKey: string | undefined;

	beforeEach(() => {
		previousHome = process.env.HOME;
		previousKey = process.env.FUSION_ENGINE_KEY;
		home = mkdtempSync(join(tmpdir(), "harness-engine-settings-"));
		process.env.HOME = home;
		delete process.env.FUSION_ENGINE_KEY;
	});

	afterEach(() => {
		if (previousHome === undefined) delete process.env.HOME;
		else process.env.HOME = previousHome;
		if (previousKey === undefined) delete process.env.FUSION_ENGINE_KEY;
		else process.env.FUSION_ENGINE_KEY = previousKey;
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
