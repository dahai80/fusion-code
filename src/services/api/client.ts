import type { ClientOptions } from "src/types/messages-protocol.js";
import { isEnvTruthy } from "../../utils/envUtils.js";
import type { LlmClient } from "../llm/client.js";

export async function getAnthropicClient({
	apiKey,
	maxRetries,
	model,
	fetchOverride,
	source,
}: {
	apiKey?: string;
	maxRetries: number;
	model?: string;
	fetchOverride?: ClientOptions["fetch"];
	source?: string;
}): Promise<LlmClient> {
	if (isEnvTruthy(process.env.FUSION_CODE_USE_FOUNDRY)) {
		throw new Error(
			"Foundry (Azure) direct connect was removed along with @anthropic-ai/sdk.\n" +
				"Set FUSION_BASE_URL to an Anthropic-compatible endpoint and configure FUSION_CLIENT_KEY;\n" +
				"that endpoint handles Azure AD signing (or unset FUSION_CODE_USE_FOUNDRY to use firstParty).",
		);
	}
	if (isEnvTruthy(process.env.FUSION_CODE_USE_OPENAI)) {
		throw new Error(
			"OpenAI direct connect was removed along with @anthropic-ai/sdk.\n" +
				"Set FUSION_BASE_URL to an Anthropic-compatible endpoint and configure FUSION_CLIENT_KEY;\n" +
				"that endpoint handles OpenAI (Azure/Bearer) signing (or unset FUSION_CODE_USE_OPENAI to use firstParty).",
		);
	}
	const { createAnthropicClient } = await import("./clientTransport.js");
	return createAnthropicClient({
		apiKey,
		maxRetries,
		model,
		fetchOverride,
		source,
	});
}

export const CLIENT_REQUEST_ID_HEADER = "x-client-request-id";

export type { ClientOptions };
