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

// OpenAI chat/completions SSE exactly as fusion-mlx emits it with
// stream_options.include_usage: text deltas, finish chunk, then the
// trailing usage-only chunk (choices: []) before [DONE].
const SSE_WITH_USAGE = [
    'data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"OK"},"finish_reason":null}]}',
    "",
    'data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
    "",
    'data: {"id":"c1","object":"chat.completion.chunk","choices":[],"usage":{"prompt_tokens":14,"completion_tokens":32,"total_tokens":46}}',
    "",
    "data: [DONE]",
    "",
].join("\n");

function sseResponse(body: string): Response {
    return new Response(body, {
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

describe("MLX intercepted /v1/messages usage passthrough (#580)", () => {
    test("message_delta carries engine usage when upstream sends terminal usage chunk", async () => {
        globalThis.fetch = (async (
            input: RequestInfo | URL,
        ): Promise<Response> => {
            const url = input instanceof Request ? input.url : String(input);
            if (url.includes("/v1/models")) return emptyModelsResponse();
            if (url.includes("/v1/chat/completions")) {
                return sseResponse(SSE_WITH_USAGE);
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
        const text = await response.text();

        const deltaLines = text
            .split("\n")
            .filter((l) => l.startsWith("data: "))
            .map((l) => JSON.parse(l.slice(6)));
        const delta = deltaLines.find(
            (e) => e.type === "message_delta",
        ) as { usage?: { input_tokens?: number; output_tokens?: number } };

        expect(delta).toBeDefined();
        expect(delta.usage?.input_tokens).toBe(14);
        expect(delta.usage?.output_tokens).toBe(32);
    });

    test("message_delta usage falls back to zeros without terminal usage chunk (documented behavior)", async () => {
        const SSE_NO_USAGE = [
            'data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"OK"},"finish_reason":null}]}',
            "",
            'data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
            "",
            "data: [DONE]",
            "",
        ].join("\n");
        globalThis.fetch = (async (
            input: RequestInfo | URL,
        ): Promise<Response> => {
            const url = input instanceof Request ? input.url : String(input);
            if (url.includes("/v1/models")) return emptyModelsResponse();
            if (url.includes("/v1/chat/completions")) {
                return sseResponse(SSE_NO_USAGE);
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
        const text = await response.text();

        const deltaLines = text
            .split("\n")
            .filter((l) => l.startsWith("data: "))
            .map((l) => JSON.parse(l.slice(6)));
        const delta = deltaLines.find(
            (e) => e.type === "message_delta",
        ) as { usage?: { input_tokens?: number; output_tokens?: number } };

        expect(delta).toBeDefined();
        expect(delta.usage?.output_tokens).toBe(0);
    });
});
