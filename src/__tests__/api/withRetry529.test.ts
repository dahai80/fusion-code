// 529 retry budget: cloud defaults to 3 strikes, but a local fusion-mlx
// engine's 529s are capacity blips (model load, concurrent local sessions)
// that self-heal in seconds — a hard fail after 3 converts a blip into a
// dead turn. Local provider targets default to the full 10-attempt budget.

import { afterEach, describe, expect, test } from "bun:test";
import { getMax529Retries } from "../../services/api/withRetry.js";

const PREV: Record<string, string | undefined> = {
	FUSION_CODE_MAX_529_RETRIES: process.env.FUSION_CODE_MAX_529_RETRIES,
	FUSION_GATEWAY_URL: process.env.FUSION_GATEWAY_URL,
	FUSION_GATEWAY_ENABLED: process.env.FUSION_GATEWAY_ENABLED,
	FUSION_MLX_ENABLED: process.env.FUSION_MLX_ENABLED,
	FUSION_MLX_BASE_URL: process.env.FUSION_MLX_BASE_URL,
	FUSION_BASE_URL: process.env.FUSION_BASE_URL,
	FUSION_CLIENT_KEY: process.env.FUSION_CLIENT_KEY,
};

afterEach(() => {
	for (const [k, v] of Object.entries(PREV)) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
});

describe("getMax529Retries", () => {
	test("local fusionMlx provider defaults to 10", () => {
		delete process.env.FUSION_CODE_MAX_529_RETRIES;
		delete process.env.FUSION_CLIENT_KEY;
		delete process.env.FUSION_BASE_URL;
		process.env.FUSION_GATEWAY_URL = "http://127.0.0.1:11432";
		expect(getMax529Retries()).toBe(10);
	});

	test("cloud firstParty keeps the 3-strike default", () => {
		delete process.env.FUSION_CODE_MAX_529_RETRIES;
		delete process.env.FUSION_GATEWAY_URL;
		delete process.env.FUSION_GATEWAY_ENABLED;
		delete process.env.FUSION_MLX_ENABLED;
		delete process.env.FUSION_MLX_BASE_URL;
		expect(getMax529Retries()).toBe(3);
	});

	test("explicit env override is honored for cloud", () => {
		process.env.FUSION_CODE_MAX_529_RETRIES = "5";
		delete process.env.FUSION_GATEWAY_URL;
		expect(getMax529Retries()).toBe(5);
	});

	test("env override caps at 10 even locally", () => {
		process.env.FUSION_CODE_MAX_529_RETRIES = "50";
		process.env.FUSION_GATEWAY_URL = "http://127.0.0.1:11432";
		expect(getMax529Retries()).toBe(10);
	});
});
