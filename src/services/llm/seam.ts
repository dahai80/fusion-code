// LLM adapter seam — main-loop integration functions
//
// the agent core calls streamViaSeam inside its withRetry callback, replacing
// anthropic.beta.messages.create({stream:true}). This function receives the
// already-built Anthropic params (produced by paramsFromContext), directly
// POSTs /v1/messages, and converts SSE -> StreamChunk -> SDK part, returning
// { stream, requestId, response } (stream is structurally compatible with
// Stream<BetaRawMessageStreamEvent>). The SDK has been fully removed; the
// seam is the only LLM path.

import { getSessionId } from "../../bootstrap/state.js";
import type { SdkFetch } from "../../types/messages-protocol.js";
import { getAnthropicApiKey } from "../../utils/auth.js";
import {
	getAPIProvider,
	isFirstPartyAnthropicBaseUrl,
} from "../../utils/model/providers.js";
import {
	captureOtelStreamUsage,
	endOtelSpan,
	isOtelTracingEnabled,
	type OtelStreamUsage,
	otelUsageAttrs,
	startOtelSpan,
} from "../../utils/telemetry/otelTracing.js";
import { createFusionMlxFetch } from "../api/fusion-mlx-adapter.js";
import {
	captureEfficiencyUsage,
	type EfficiencyStreamUsage,
	efficiencyBeforeDispatch,
	efficiencySettle,
} from "../efficiency/seamHooks.js";
import { type SseState, sseToChunk } from "./adapter.js";
import { debugHeapSnapshotAtApiRequest } from "../../utils/turnGC.js";
import { chunkStreamToSdkParts, type SdkPart } from "./chunkToPart.js";
import { postMessages } from "./httpClient.js";
import { parseSseStream } from "./sseStream.js";
import type { StreamChunk } from "./types.js";

// Placeholder baseUrl: the MLX override intercepts via
// url.includes("/v1/messages").
const MLX_PLACEHOLDER_BASE = "http://fusion-mlx.local";

function resolveFirstPartyBaseUrl(): string {
	// No default provider: FUSION_BASE_URL (or FUSION_BASE_URL compat alias)
	// must point at an Anthropic-protocol-compatible endpoint.
	const baseUrl = process.env.FUSION_BASE_URL;
	if (!baseUrl) {
		throw new Error(
			"No LLM endpoint configured. Set FUSION_BASE_URL to an Anthropic-protocol-compatible endpoint and FUSION_CLIENT_KEY for auth.",
		);
	}
	return baseUrl;
}

// Resolve the seam endpoint (baseUrl/apiKey/firstParty/fetchFn), shared by
// streamViaSeam and createSeamClient.
// provider is inferred from the model: fusionMlx uses the MLX override fetch,
// everything else direct-connects as firstParty.
export function resolveSeamEndpoint(model: string): {
	baseUrl: string;
	apiKey?: string;
	firstParty: boolean;
	fetchFn?: SdkFetch;
} {
	const provider = getAPIProvider(model);
	if (provider === "fusionMlx") {
		return {
			baseUrl: MLX_PLACEHOLDER_BASE,
			firstParty: false,
			fetchFn: createFusionMlxFetch(model) as SdkFetch,
		};
	}
	return {
		baseUrl: resolveFirstPartyBaseUrl(),
		apiKey: getAnthropicApiKey() ?? undefined,
		firstParty: isFirstPartyAnthropicBaseUrl(),
	};
}

// Core: stream the request through the seam layer, return an async stream of
// SDK parts.
// params is the Anthropic /v1/messages request body (may or may not already
// carry stream:true; this function forces stream).
// extraHeaders: tracking headers (session-id/x-app etc.), injected into
// postMessages' extraHeaders.
export type SeamStreamResult = {
	stream: AsyncIterable<SdkPart>;
	requestId?: string;
	response: Response;
};

// Returns { stream, requestId, response }:
//   - stream: async iterator of SDK parts, structurally compatible with
//     Stream<BetaRawMessageStreamEvent>
//   - requestId / response: for the caller (the agent core) to fill
//     streamRequestId/streamResponse, preserving the old SDK .withResponse()
//     request_id tracking and body-cancellation capability.
export async function streamViaSeam(
	params: Record<string, unknown>,
	signal: AbortSignal,
	model: string,
	extraHeaders?: Record<string, string>,
): Promise<SeamStreamResult> {
	// RFC-012 stage 1b (issue #506): reserve compute from the task balance
	// before dispatch; reduce max_output or reject when the balance cannot
	// cover the call. No-op (identity absent) = byte-identical behavior.
	const plan = efficiencyBeforeDispatch({
		messages: params.messages,
		maxTokens: typeof params.max_tokens === "number" ? params.max_tokens : null,
		model,
	});
	if (plan.reservation && plan.maxOutputTokens !== null) {
		params = { ...params, max_tokens: plan.maxOutputTokens };
	} else if (
		plan.reservation === null &&
		plan.maxOutputTokens === null &&
		plan.uncachedEstimate > 0
	) {
		// planRequest rejected before dispatch — break report already emitted.
		throw new Error(
			`[efficiency] dispatch rejected: task budget cannot cover uncached_estimate=${plan.uncachedEstimate}`,
		);
	}
	const body = JSON.stringify({ ...params, stream: true });
	debugHeapSnapshotAtApiRequest();
	const { baseUrl, apiKey, firstParty, fetchFn } = resolveSeamEndpoint(model);

	let response: Response;
	let requestId: string | undefined;
	try {
		const posted = await postMessages({
			baseUrl,
			body,
			apiKey,
			firstParty,
			signal,
			fetchFn,
			extraHeaders,
		});
		response = posted.response;
		requestId = posted.requestId;
		if (!response.body) {
			throw new Error("streamViaSeam: response body missing");
		}
	} catch (error) {
		// Failed dispatches are still billed (known lower bound).
		if (plan.reservation) {
			await efficiencySettle(
				plan.reservation,
				{
					prompt_total: 0,
					prompt_cached: 0,
					completion_total: 0,
					requestId: plan.reservation.request_id,
					reasoning_tokens: null,
					visible_tokens: null,
					done: false,
				},
				error,
			);
		}
		throw error;
	}

	// SSE -> StreamChunk -> SdkPart
	const state: SseState = {};
	const chunks: AsyncIterable<StreamChunk> = (async function* () {
		for await (const evt of parseSseStream(response.body, signal)) {
			const chunk = sseToChunk(evt.event, evt.data, state);
			if (chunk) yield chunk;
		}
	})();

	const sdkParts = chunkStreamToSdkParts(chunks);

	// RFC-012 stage 1b: usage capture + final-frame settlement (issue #506).
	const efficiencyUsage: EfficiencyStreamUsage | null = plan.reservation
		? {
				prompt_total: 0,
				prompt_cached: 0,
				completion_total: 0,
				requestId: plan.reservation.request_id,
				reasoning_tokens: null,
				visible_tokens: null,
				done: false,
			}
		: null;
	let streamError: unknown;

	// P1.3: OTel LLM span at the single seam chokepoint — every streaming
	// caller (the agent core main loop, LlmClient.streamMessages) gets exactly one
	// span per HTTP POST, with GenAI token usage from the stream events.
	// Default-off (FUSION_CODE_OTEL_ENDPOINT); off = passthrough, byte-identical.
	const otelEnabled = isOtelTracingEnabled();
	const otelLlmSpan = otelEnabled
		? startOtelSpan("gen_ai.llm", {
				"gen_ai.operation.name": "stream",
				"gen_ai.request.model": model,
				"session.id": getSessionId(),
			})
		: null;
	const usage: OtelStreamUsage = {};
	if (!otelEnabled && !efficiencyUsage) {
		return { stream: sdkParts, requestId, response };
	}
	const wrappedStream = (async function* () {
		try {
			for await (const part of sdkParts) {
				if (otelEnabled) {
					captureOtelStreamUsage(part, usage);
				}
				if (efficiencyUsage) {
					captureEfficiencyUsage(part, efficiencyUsage);
				}
				yield part;
			}
		} catch (error) {
			streamError = error;
			throw error;
		} finally {
			if (otelLlmSpan) {
				endOtelSpan(otelLlmSpan, otelUsageAttrs(usage));
			}
			if (efficiencyUsage && plan.reservation) {
				await efficiencySettle(
					plan.reservation,
					efficiencyUsage,
					streamError,
					requestId,
				);
			}
		}
	})();

	return {
		stream: wrappedStream,
		requestId,
		response,
	};
}
