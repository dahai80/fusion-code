import { afterEach, describe, expect, test } from "bun:test";
import {
	calculateUSDCost,
	getEnvModelPriceOverride,
	getModelCosts,
} from "../../utils/modelCost.js";

const UNKNOWN_MODEL = "glm-5.3-flash";

function usage(input: number, output: number) {
	return {
		input_tokens: input,
		output_tokens: output,
	} as Parameters<typeof calculateUSDCost>[1];
}

afterEach(() => {
	delete process.env.FUSION_MODEL_PRICE;
	delete process.env.FUSION_MLX_DISABLED;
});

describe("unknown-model cost fallback", () => {
	test("unknown model uses the low tier, not the Opus tier", () => {
		// Pin the provider: the full-suite run shares process env with test
		// files that enable the local MLX provider (zero cost for everything).
		process.env.FUSION_MLX_DISABLED = "1";
		const costs = getModelCosts(UNKNOWN_MODEL, usage(1000, 1000));
		// COST_HAIKU_45: $1/$5 per Mtok.
		expect(costs.inputTokens).toBe(1);
		expect(costs.outputTokens).toBe(5);
	});

	test("FUSION_MODEL_PRICE override applies to unknown models", () => {
		process.env.FUSION_MLX_DISABLED = "1";
		process.env.FUSION_MODEL_PRICE = "0.11, 0.44";
		const costs = getModelCosts(UNKNOWN_MODEL, usage(1000, 1000));
		expect(costs.inputTokens).toBe(0.11);
		expect(costs.outputTokens).toBe(0.44);
		// Cache rates derived from the input price.
		expect(costs.promptCacheWriteTokens).toBeCloseTo(0.1375);
		expect(costs.promptCacheReadTokens).toBeCloseTo(0.011);
	});

	test("malformed FUSION_MODEL_PRICE is ignored", () => {
		process.env.FUSION_MODEL_PRICE = "abc,def";
		expect(getEnvModelPriceOverride()).toBeNull();
		process.env.FUSION_MODEL_PRICE = "1";
		expect(getEnvModelPriceOverride()).toBeNull();
		process.env.FUSION_MODEL_PRICE = "-1,2";
		expect(getEnvModelPriceOverride()).toBeNull();
	});

	test("known models are unaffected by the override", () => {
		process.env.FUSION_MLX_DISABLED = "1";
		process.env.FUSION_MODEL_PRICE = "0.11,0.44";
		const cost = calculateUSDCost(UNKNOWN_MODEL, usage(1_000_000, 0));
		expect(cost).toBeCloseTo(0.11);
	});
});
