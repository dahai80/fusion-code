import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	_resetOriginalFetch,
	clearMlxCapabilitiesCache,
	createFusionMlxFetch,
} from "../../services/api/index.js";

const originalEnv = { ...process.env };
const realFetch = globalThis.fetch;

function emptyModelsResponse(): Response {
	return new Response(JSON.stringify({ object: "list", data: [] }), {
		status: 200,
		headers: { "content-type": "application/json" },
	});
}

function streamResponse(): Response {
	return new Response("data: [DONE]\n\n", {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});
}

beforeEach(() => {
	process.env.FUSION_MLX_BASE_URL = "http://127.0.0.1:19999";
	delete process.env.FUSION_GATEWAY_URL;
	delete process.env.FUSION_CODE_ADAPTERS;
	_resetOriginalFetch();
	clearMlxCapabilitiesCache();
});

afterEach(() => {
	process.env = originalEnv;
	globalThis.fetch = realFetch;
	_resetOriginalFetch();
	clearMlxCapabilitiesCache();
});

describe("MLX streaming usage requests (#572)", () => {
	test("messages interception requests terminal usage", async () => {
		let captured: Record<string, unknown> = {};
		globalThis.fetch = (async (
			input: RequestInfo | URL,
			init?: RequestInit,
		): Promise<Response> => {
			const url = input instanceof Request ? input.url : String(input);
			if (url.includes("/v1/models")) return emptyModelsResponse();
			if (url.includes("/v1/chat/completions")) {
				captured = JSON.parse(init?.body as string);
				return streamResponse();
			}
			throw new Error(`Unexpected request: ${url}`);
		}) as typeof fetch;

		const mlxFetch = createFusionMlxFetch("plain-test-model");
		const response = await mlxFetch("http://127.0.0.1:19999/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				stream: true,
				max_tokens: 16,
				messages: [{ role: "user", content: "hi" }],
			}),
		});
		await response.text();

		expect(captured.stream).toBe(true);
		expect(captured.stream_options).toEqual({ include_usage: true });
	});

	test("direct streaming generator requests terminal usage", async () => {
		const adapter = await import("../../services/api/index.js");
		adapter._resetMlxBaseUrl();
		let captured: Record<string, unknown> = {};
		globalThis.fetch = (async (
			input: RequestInfo | URL,
			init?: RequestInit,
		): Promise<Response> => {
			const url = input instanceof Request ? input.url : String(input);
			if (url.includes("/v1/models")) return emptyModelsResponse();
			if (url.includes("/v1/chat/completions")) {
				captured = JSON.parse(init?.body as string);
				return streamResponse();
			}
			throw new Error(`Unexpected request: ${url}`);
		}) as typeof fetch;

		const events = adapter.streamFusionMlx({
			model: "plain-test-model",
			messages: [{ role: "user", content: "hi" }],
			max_tokens: 16,
		});
		for await (const _event of events) {
		}

		expect(captured.stream).toBe(true);
		expect(captured.stream_options).toEqual({ include_usage: true });
	});
});
