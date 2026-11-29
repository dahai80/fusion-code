// Regression: mlxFetchWithRetry FIRST attempt had no header-phase timeout.
// When the engine accepts the connection but never returns response headers
// (wedged scheduler slot, fusion-mlx#1770 recovery window), the request hung
// forever: the 90s stream idle timeout only guards after headers arrive, and
// AbortSignal.timeout(warmupTimeout) was only armed on the retry path.
// Bench T05 2026-11-29 sat silent ~14min behind this gap.
//
// Test: mock fetch where the first /v1/chat/completions call never resolves
// (rejects on abort), the second returns a valid completion. With
// FUSION_MLX_WARMUP_TIMEOUT_MS=100 the first attempt must abort, the retry
// must succeed, and the total wall must be far below the outer 120s
// non-stream timeout (proving the header timer, not the outer bound, fired).

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	_resetOriginalFetch,
	clearMlxCapabilitiesCache,
	createFusionMlxFetch,
} from "../../services/api/index.js";

function mlxOkResponse(): Response {
	return new Response(
		JSON.stringify({
			id: "cmpl-header-timeout",
			object: "chat.completion",
			created: 1,
			model: "test-model",
			choices: [
				{
					index: 0,
					message: { role: "assistant", content: "ok" },
					finish_reason: "stop",
				},
			],
			usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
		}),
		{ status: 200, headers: { "Content-Type": "application/json" } },
	);
}

function emptyModelsResponse(): Response {
	return new Response(JSON.stringify({ data: [] }), {
		status: 200,
		headers: { "Content-Type": "application/json" },
	});
}

describe("mlxFetchWithRetry header-phase timeout", () => {
	let originalFetch: typeof globalThis.fetch;
	let chatCalls: number;
	let cleanup: (() => void) | undefined;

	beforeEach(() => {
		originalFetch = globalThis.fetch;
		chatCalls = 0;
		process.env.FUSION_MLX_WARMUP_TIMEOUT_MS = "100";
	});

	afterEach(() => {
		delete process.env.FUSION_MLX_WARMUP_TIMEOUT_MS;
		cleanup?.();
		clearMlxCapabilitiesCache();
		_resetOriginalFetch();
		globalThis.fetch = originalFetch;
	});

	test("first attempt aborts on missing headers and retry succeeds", async () => {
		const firstAttemptStart = Date.now();
		const mockFetch = ((
			url: RequestInfo | URL,
			init?: RequestInit,
		): Promise<Response> => {
			const urlStr = String(url);
			if (urlStr.includes("/v1/models")) {
				return Promise.resolve(emptyModelsResponse());
			}
			if (urlStr.includes("/v1/chat/completions")) {
				chatCalls += 1;
				if (chatCalls === 1) {
					return new Promise<Response>((_, reject) => {
						init?.signal?.addEventListener("abort", () => {
							reject(
								new DOMException(
									"The operation was aborted.",
									"AbortError",
								),
							);
						});
					});
				}
				const headerGap = Date.now() - firstAttemptStart;
				expect(headerGap).toBeLessThan(10_000);
				expect(headerGap).toBeGreaterThanOrEqual(100);
				return Promise.resolve(mlxOkResponse());
			}
			return Promise.reject(new Error(`unexpected url: ${urlStr}`));
		}) as typeof globalThis.fetch;
		globalThis.fetch = mockFetch;

		const mlxFetch = createFusionMlxFetch("plain-test-model");
		const response = await mlxFetch("http://127.0.0.1:11434/v1/messages", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				model: "plain-test-model",
				max_tokens: 16,
				messages: [{ role: "user", content: "hi" }],
			}),
		});
		expect(response.status).toBe(200);
		expect(chatCalls).toBe(2);
	});
});
