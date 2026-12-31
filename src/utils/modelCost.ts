import type { AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS } from "src/services/analytics/index.js";
import { logEvent } from "src/services/analytics/index.js";
import type { BetaUsage as Usage } from "src/types/messages-protocol.js";
import { setHasUnknownModelCost } from "../bootstrap/state.js";
import { isFastModeEnabled } from "./fastMode.js";
import {
	HAIKU_3_5_CONFIG,
	SONNET_3_5_V2_CONFIG,
	SONNET_3_7_CONFIG,
	HAIKU_4_5_CONFIG,
	OPUS_4_1_CONFIG,
	OPUS_4_5_CONFIG,
	OPUS_4_6_CONFIG,
	OPUS_4_CONFIG,
	SONNET_4_5_CONFIG,
	SONNET_4_6_CONFIG,
	SONNET_4_CONFIG,
} from "./model/configs.js";
import {
	firstPartyNameToCanonical,
	getCanonicalName,
	type ModelShortName,
} from "./model/model.js";

import { isFusionMlxProvider } from "./model/providers.js";

// @see https://platform.fusion-code.com/docs/en/pricing
export type ModelCosts = {
	inputTokens: number;
	outputTokens: number;
	promptCacheWriteTokens: number;
	promptCacheReadTokens: number;
	webSearchRequests: number;
};

// Standard pricing tier for Sonnet models: $3 input / $15 output per Mtok
export const COST_TIER_3_15 = {
	inputTokens: 3,
	outputTokens: 15,
	promptCacheWriteTokens: 3.75,
	promptCacheReadTokens: 0.3,
	webSearchRequests: 0.01,
} as const satisfies ModelCosts;

// Pricing tier for Opus 4/4.1: $15 input / $75 output per Mtok
export const COST_TIER_15_75 = {
	inputTokens: 15,
	outputTokens: 75,
	promptCacheWriteTokens: 18.75,
	promptCacheReadTokens: 1.5,
	webSearchRequests: 0.01,
} as const satisfies ModelCosts;

// Pricing tier for Opus 4.5: $5 input / $25 output per Mtok
export const COST_TIER_5_25 = {
	inputTokens: 5,
	outputTokens: 25,
	promptCacheWriteTokens: 6.25,
	promptCacheReadTokens: 0.5,
	webSearchRequests: 0.01,
} as const satisfies ModelCosts;

// Fast mode pricing for Opus 4.6: $30 input / $150 output per Mtok
export const COST_TIER_30_150 = {
	inputTokens: 30,
	outputTokens: 150,
	promptCacheWriteTokens: 37.5,
	promptCacheReadTokens: 3,
	webSearchRequests: 0.01,
} as const satisfies ModelCosts;

// Pricing for Haiku 3.5: $0.80 input / $4 output per Mtok
export const COST_HAIKU_35 = {
	inputTokens: 0.8,
	outputTokens: 4,
	promptCacheWriteTokens: 1,
	promptCacheReadTokens: 0.08,
	webSearchRequests: 0.01,
} as const satisfies ModelCosts;

// Pricing for Haiku 4.5: $1 input / $5 output per Mtok
export const COST_HAIKU_45 = {
	inputTokens: 1,
	outputTokens: 5,
	promptCacheWriteTokens: 1.25,
	promptCacheReadTokens: 0.1,
	webSearchRequests: 0.01,
} as const satisfies ModelCosts;

// ─── Fusion-MLX local model costs (zero cost) ─────────────────────
// Local inference has no API fees; cost displays as 0.
export const COST_LOCAL_MLX = {
	inputTokens: 0,
	outputTokens: 0,
	promptCacheWriteTokens: 0,
	promptCacheReadTokens: 0,
	webSearchRequests: 0,
} as const satisfies ModelCosts;

// Low-tier estimate for models absent from MODEL_COSTS (e.g. gateway-routed
// third-party models). Far closer to flash-class pricing than the Opus tier;
// the unknown-model flag still marks these numbers as inaccurate.
const DEFAULT_UNKNOWN_MODEL_COST = COST_HAIKU_45;

/**
 * Optional operator override for unknown-model pricing: FUSION_MODEL_PRICE
 * is "input,output" USD per million tokens. Cache write/read derive from the
 * input price (1.25x / 0.1x, the common provider convention). Set it when
 * gateway models have known prices so cost tracking stops estimating.
 */
export function getEnvModelPriceOverride(): ModelCosts | null {
    const raw = process.env.FUSION_MODEL_PRICE;
    if (!raw) return null;
    const parts = raw.split(",").map((p) => Number(p.trim()));
    if (parts.length !== 2 || parts.some((p) => !Number.isFinite(p) || p < 0)) {
        return null;
    }
    const [input, output] = parts;
    return {
        inputTokens: input,
        outputTokens: output,
        promptCacheWriteTokens: input * 1.25,
        promptCacheReadTokens: input * 0.1,
        webSearchRequests: 0.01,
    };
}

/**
 * Get the cost tier for Opus 4.6 based on fast mode.
 */
export function getOpus46CostTier(fastMode: boolean): ModelCosts {
	if (isFastModeEnabled() && fastMode) {
		return COST_TIER_30_150;
	}
	return COST_TIER_5_25;
}

// @[MODEL LAUNCH]: Add a pricing entry for the new model below.
// Costs from https://platform.fusion-code.com/docs/en/pricing
// Web search cost: $10 per 1000 requests = $0.01 per request
export const MODEL_COSTS: Record<ModelShortName, ModelCosts> = {
	[firstPartyNameToCanonical(HAIKU_3_5_CONFIG.firstParty)]:
		COST_HAIKU_35,
	[firstPartyNameToCanonical(HAIKU_4_5_CONFIG.firstParty)]:
		COST_HAIKU_45,
	[firstPartyNameToCanonical(SONNET_3_5_V2_CONFIG.firstParty)]:
		COST_TIER_3_15,
	[firstPartyNameToCanonical(SONNET_3_7_CONFIG.firstParty)]:
		COST_TIER_3_15,
	[firstPartyNameToCanonical(SONNET_4_CONFIG.firstParty)]:
		COST_TIER_3_15,
	[firstPartyNameToCanonical(SONNET_4_5_CONFIG.firstParty)]:
		COST_TIER_3_15,
	[firstPartyNameToCanonical(SONNET_4_6_CONFIG.firstParty)]:
		COST_TIER_3_15,
	[firstPartyNameToCanonical(OPUS_4_CONFIG.firstParty)]: COST_TIER_15_75,
	[firstPartyNameToCanonical(OPUS_4_1_CONFIG.firstParty)]:
		COST_TIER_15_75,
	[firstPartyNameToCanonical(OPUS_4_5_CONFIG.firstParty)]:
		COST_TIER_5_25,
	[firstPartyNameToCanonical(OPUS_4_6_CONFIG.firstParty)]:
		COST_TIER_5_25,
	// Fusion-MLX local model (zero cost)
	"fusion-mlx-local": COST_LOCAL_MLX,
	"fusion-mlx-code": COST_LOCAL_MLX,
};

/**
 * Calculates the USD cost based on token usage and model cost configuration
 */
function tokensToUSDCost(modelCosts: ModelCosts, usage: Usage): number {
	return (
		(usage.input_tokens / 1_000_000) * modelCosts.inputTokens +
		(usage.output_tokens / 1_000_000) * modelCosts.outputTokens +
		((usage.cache_read_input_tokens ?? 0) / 1_000_000) *
			modelCosts.promptCacheReadTokens +
		((usage.cache_creation_input_tokens ?? 0) / 1_000_000) *
			modelCosts.promptCacheWriteTokens +
		(usage.server_tool_use?.web_search_requests ?? 0) *
			modelCosts.webSearchRequests
	);
}

export function getModelCosts(model: string, _usage: Usage): ModelCosts {
	// Fusion-MLX local model: zero cost
	if (
		isFusionMlxProvider() ||
		model.startsWith("fusion-mlx") ||
		model === "default"
	) {
		return COST_LOCAL_MLX;
	}

	const shortName = getCanonicalName(model);

	const costs = MODEL_COSTS[shortName];
	if (!costs) {
		trackUnknownModelCost(model, shortName);
		// A model that is still unknown after alias resolution is a
		// third-party/gateway model: use the operator price override when
		// set, otherwise the low estimate tier. Falling back to the default
		// main-loop model's pricing billed flash-class models at Sonnet/Opus
		// rates.
		return getEnvModelPriceOverride() ?? DEFAULT_UNKNOWN_MODEL_COST;
	}
	return costs;
}

function trackUnknownModelCost(model: string, shortName: ModelShortName): void {
	logEvent("fusion_unknown_model_cost", {
		model: model as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
		shortName:
			shortName as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
	});
	setHasUnknownModelCost();
}

// Calculate the cost of a query in US dollars.
// If the model's costs are not found, use the default model's costs.
export function calculateUSDCost(resolvedModel: string, usage: Usage): number {
	const modelCosts = getModelCosts(resolvedModel, usage);
	return tokensToUSDCost(modelCosts, usage);
}

/**
 * Calculate cost from raw token counts without requiring a full BetaUsage object.
 * Useful for side queries (e.g. classifier) that track token counts independently.
 */
export function calculateCostFromTokens(
	model: string,
	tokens: {
		inputTokens: number;
		outputTokens: number;
		cacheReadInputTokens: number;
		cacheCreationInputTokens: number;
	},
): number {
	const usage: Usage = {
		input_tokens: tokens.inputTokens,
		output_tokens: tokens.outputTokens,
		cache_read_input_tokens: tokens.cacheReadInputTokens,
		cache_creation_input_tokens: tokens.cacheCreationInputTokens,
	} as Usage;
	return calculateUSDCost(model, usage);
}

function formatPrice(price: number): string {
	// Format price: integers without decimals, others with 2 decimal places
	// e.g., 3 -> "$3", 0.8 -> "$0.80", 22.5 -> "$22.50"
	if (Number.isInteger(price)) {
		return `$${price}`;
	}
	return `$${price.toFixed(2)}`;
}

/**
 * Format model costs as a pricing string for display
 * e.g., "$3/$15 per Mtok"
 */
export function formatModelPricing(costs: ModelCosts): string {
	if (costs.inputTokens === 0 && costs.outputTokens === 0) {
		return "Local (free)";
	}
	return `${formatPrice(costs.inputTokens)}/${formatPrice(costs.outputTokens)} per Mtok`;
}

/**
 * Get formatted pricing string for a model
 * Accepts either a short name or full model name
 * Returns undefined if model is not found
 */
export function getModelPricingString(model: string): string | undefined {
	const shortName = getCanonicalName(model);
	const costs = MODEL_COSTS[shortName];
	if (!costs) return undefined;
	return formatModelPricing(costs);
}
