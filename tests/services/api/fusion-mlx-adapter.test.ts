/**
 * fusion-mlx-adapter 测试
 *
 * 验证：
 * 1. 健康检查 (checkFusionMlxHealth)
 * 2. 模型列表 (getFusionMlxModels)
 * 3. 推荐代码模型 (getRecommendedCodeModel)
 * 4. 非流式查询 (queryFusionMlx)
 * 5. 流式查询 (streamFusionMlx)
 * 6. Embeddings (getFusionMlxEmbeddings)
 * 7. 配置助手 (shouldUseFusionMlx, getDefaultMlxModel)
 * 8. Fetch 适配器 (createFusionMlxFetch)
 */
import { beforeEach, describe, expect, it, spyOn } from "bun:test";
import {
	_resetMlxBaseUrl,
	_resetMlxCircuitBreaker,
	_resetOriginalFetch,
	checkFusionMlxHealth,
	clearMlxCapabilitiesCache,
	createFusionMlxFetch,
	getDefaultMlxModel,
	getFusionMlxEmbeddings,
	getFusionMlxModels,
	getMlxEndpointDebug,
	getRecommendedCodeModel,
	queryFusionMlx,
	shouldUseFusionMlx,
	streamFusionMlx,
} from "../../../src/services/api/fusion-mlx-adapter.js";

// ─── Helpers ──────────────────────────────────────────────────

beforeEach(() => {
	_resetOriginalFetch();
	_resetMlxCircuitBreaker();
	_resetMlxBaseUrl();
});

/**
 * Create a mock fetch response.
 */
function mockResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

/**
 * Create a mock SSE stream response.
 */
function mockSSEResponse(lines: string[]): Response {
	const encoder = new TextEncoder();
	const body = new ReadableStream({
		start(controller) {
			for (const line of lines) {
				controller.enqueue(encoder.encode(`${line}\n`));
			}
			controller.close();
		},
	});
	return new Response(body, {
		headers: { "content-type": "text/event-stream" },
	});
}

// ─── checkFusionMlxHealth ─────────────────────────────────────

describe("checkFusionMlxHealth", () => {
	beforeEach(() => {
		// Clean env for each test
		delete process.env.FUSION_MLX_BASE_URL;
		delete process.env.MLX_BASE_URL;
	});

	it("should return available=true when service is healthy", async () => {
		const mockFetch = spyOn(globalThis, "fetch").mockImplementation(
			async (url) => {
				if (String(url).includes("/v1/models")) {
					return mockResponse({
						object: "list",
						data: [
							{
								id: "qwen2.5-coder",
								object: "model",
								created: 100,
								owned_by: "local",
							},
						],
					});
				}
				return mockResponse({});
			},
		);

		try {
			const result = await checkFusionMlxHealth();
			expect(result.available).toBe(true);
			expect(result.version).toBe("unknown");
			expect(result.models).toContain("qwen2.5-coder");
		} finally {
			mockFetch.mockRestore();
		}
	});

	it("should return available=false when health check fails", async () => {
		const mockFetch = spyOn(globalThis, "fetch").mockImplementation(
			async () => {
				throw new Error("Connection refused");
			},
		);

		try {
			const result = await checkFusionMlxHealth();
			expect(result.available).toBe(false);
			expect(result.models).toEqual([]);
		} finally {
			mockFetch.mockRestore();
		}
	});

	it("should return available=false when models endpoint fails", async () => {
		const mockFetch = spyOn(globalThis, "fetch").mockImplementation(
			async (url) => {
				if (String(url).includes("/v1/models")) {
					return new Response(null, { status: 503 });
				}
				return mockResponse({});
			},
		);

		try {
			const result = await checkFusionMlxHealth();
			expect(result.available).toBe(false);
		} finally {
			mockFetch.mockRestore();
		}
	});

	it("should use FUSION_MLX_BASE_URL when set", async () => {
		// isAllowedMlxHostname now WARNs (but allows) non-local hosts instead of
		// falling back. Use localhost (allowed, yet distinct from the default) so
		// this asserts the env var is actually honored without triggering the warn.
		process.env.FUSION_GATEWAY_URL = "http://localhost:11432";
		process.env.FUSION_MLX_BASE_URL = "http://localhost:11432";
		let calledUrl = "";
		const mockFetch = spyOn(globalThis, "fetch").mockImplementation(
			async (url) => {
				calledUrl = String(url);
				if (String(url).includes("/v1/models")) {
					return mockResponse({ object: "list", data: [] });
				}
				return mockResponse({});
			},
		);

		try {
			await checkFusionMlxHealth();
			expect(calledUrl).toContain("localhost:11432");
			expect(calledUrl).toContain("/v1/models");
		} finally {
			mockFetch.mockRestore();
			// Restore env: leaked FUSION_GATEWAY_URL changes MLX gateway URL
			// resolution in later suites (doctor diagnostics, config discovery).
			delete process.env.FUSION_GATEWAY_URL;
			delete process.env.FUSION_MLX_BASE_URL;
		}
	});
});

// ─── getMlxEndpointDebug (#290) ───────────────────────────────

describe("getMlxEndpointDebug", () => {
	it("reports FUSION_GATEWAY_URL as source when it shadows FUSION_MLX_BASE_URL", () => {
		process.env.FUSION_GATEWAY_URL = "http://127.0.0.1:19999";
		process.env.FUSION_MLX_BASE_URL = "http://127.0.0.1:11434";
		try {
			const ep = getMlxEndpointDebug();
			expect(ep.url).toBe("http://127.0.0.1:19999");
			expect(ep.source).toBe("FUSION_GATEWAY_URL");
		} finally {
			delete process.env.FUSION_GATEWAY_URL;
			delete process.env.FUSION_MLX_BASE_URL;
			_resetMlxBaseUrl();
		}
	});

	it("reports FUSION_MLX_BASE_URL when gateway URL is absent", () => {
		delete process.env.FUSION_GATEWAY_URL;
		process.env.FUSION_MLX_BASE_URL = "http://127.0.0.1:11434";
		try {
			const ep = getMlxEndpointDebug();
			expect(ep.url).toBe("http://127.0.0.1:11434");
			expect(ep.source).toBe("FUSION_MLX_BASE_URL");
		} finally {
			delete process.env.FUSION_MLX_BASE_URL;
			_resetMlxBaseUrl();
		}
	});

	it("reports default when no env override is set", () => {
		delete process.env.FUSION_GATEWAY_URL;
		delete process.env.FUSION_MLX_BASE_URL;
		delete process.env.MLX_BASE_URL;
		const ep = getMlxEndpointDebug();
		expect(ep.url).toBe("http://127.0.0.1:11432");
		expect(ep.source).toBe("default");
	});
});

// ─── getFusionMlxModels ───────────────────────────────────────

describe("getFusionMlxModels", () => {
	beforeEach(() => {
		delete process.env.FUSION_MLX_BASE_URL;
	});

	it("should return model list on success", async () => {
		const mockFetch = spyOn(globalThis, "fetch").mockImplementation(
			async (url) => {
				if (String(url).includes("/v1/models")) {
					return mockResponse({
						object: "list",
						data: [
							{
								id: "qwen2.5-coder",
								object: "model",
								created: 100,
								owned_by: "local",
							},
							{
								id: "deepseek-coder",
								object: "model",
								created: 101,
								owned_by: "local",
								max_input_tokens: 32768,
							},
						],
					});
				}
				return mockResponse({});
			},
		);

		try {
			const models = await getFusionMlxModels();
			expect(models).toHaveLength(2);
			expect(models[0].id).toBe("qwen2.5-coder");
			expect(models[1].max_input_tokens).toBe(32768);
		} finally {
			mockFetch.mockRestore();
		}
	});

	it("should return empty array on fetch failure", async () => {
		const mockFetch = spyOn(globalThis, "fetch").mockImplementation(
			async () => {
				throw new Error("Network error");
			},
		);

		try {
			const models = await getFusionMlxModels();
			expect(models).toEqual([]);
		} finally {
			mockFetch.mockRestore();
		}
	});

	it("should return empty array on non-ok response", async () => {
		const mockFetch = spyOn(globalThis, "fetch").mockImplementation(
			async (url) => {
				if (String(url).includes("/v1/models")) {
					return new Response(null, { status: 500 });
				}
				return mockResponse({});
			},
		);

		try {
			const models = await getFusionMlxModels();
			expect(models).toEqual([]);
		} finally {
			mockFetch.mockRestore();
		}
	});
});

// ─── getRecommendedCodeModel ──────────────────────────────────

describe("getRecommendedCodeModel", () => {
	it("should prefer code models", async () => {
		const mockFetch = spyOn(globalThis, "fetch").mockImplementation(
			async (url) => {
				if (String(url).includes("/v1/models")) {
					return mockResponse({
						object: "list",
						data: [
							{
								id: "llama3.2",
								object: "model",
								created: 100,
								owned_by: "local",
							},
							{
								id: "qwen2.5-coder",
								object: "model",
								created: 101,
								owned_by: "local",
							},
						],
					});
				}
				return mockResponse({});
			},
		);

		try {
			const model = await getRecommendedCodeModel();
			expect(model).toBe("qwen2.5-coder");
		} finally {
			mockFetch.mockRestore();
		}
	});

	it("should return first model if no code model found", async () => {
		const mockFetch = spyOn(globalThis, "fetch").mockImplementation(
			async (url) => {
				if (String(url).includes("/v1/models")) {
					return mockResponse({
						object: "list",
						data: [
							{
								id: "llama3.2",
								object: "model",
								created: 100,
								owned_by: "local",
							},
						],
					});
				}
				return mockResponse({});
			},
		);

		try {
			const model = await getRecommendedCodeModel();
			expect(model).toBe("llama3.2");
		} finally {
			mockFetch.mockRestore();
		}
	});

	it("should return null when no models available", async () => {
		const mockFetch = spyOn(globalThis, "fetch").mockImplementation(
			async (url) => {
				if (String(url).includes("/v1/models")) {
					return mockResponse({ object: "list", data: [] });
				}
				return mockResponse({});
			},
		);

		try {
			const model = await getRecommendedCodeModel();
			expect(model).toBeNull();
		} finally {
			mockFetch.mockRestore();
		}
	});
});

// ─── queryFusionMlx ───────────────────────────────────────────

describe("queryFusionMlx", () => {
	beforeEach(() => {
		delete process.env.FUSION_MLX_TIMEOUT_MS;
	});

	it("should return text response for a basic query", async () => {
		const mockFetch = spyOn(globalThis, "fetch").mockImplementation(
			async (url, init) => {
				if (String(url).includes("/v1/chat/completions")) {
					const body = JSON.parse((init as RequestInit).body as string);
					expect(body.model).toBe("qwen2.5-coder");
					expect(body.messages).toHaveLength(1);
					expect(body.stream).toBe(false);

					return mockResponse({
						id: "chatcmpl-123",
						object: "chat.completion",
						created: 100,
						model: "qwen2.5-coder",
						choices: [
							{
								index: 0,
								message: { role: "assistant", content: "Hello!" },
								finish_reason: "stop",
							},
						],
						usage: {
							prompt_tokens: 10,
							completion_tokens: 5,
							total_tokens: 15,
						},
					});
				}
				return mockResponse({});
			},
		);

		try {
			const result = await queryFusionMlx({
				model: "qwen2.5-coder",
				messages: [{ role: "user", content: "Hi" }],
			});
			expect(result.id).toBe("chatcmpl-123");
			expect(result.content[0]).toHaveProperty("type", "text");
			expect((result.content[0] as { text: string }).text).toBe("Hello!");
			expect(result.usage.input_tokens).toBe(10);
			expect(result.usage.output_tokens).toBe(5);
		} finally {
			mockFetch.mockRestore();
		}
	});

	it("should handle tool calls in response", async () => {
		const mockFetch = spyOn(globalThis, "fetch").mockImplementation(
			async (url) => {
				if (String(url).includes("/v1/chat/completions")) {
					return mockResponse({
						id: "chatcmpl-456",
						object: "chat.completion",
						created: 101,
						model: "deepseek-coder",
						choices: [
							{
								index: 0,
								message: {
									role: "assistant",
									content: null,
									tool_calls: [
										{
											id: "call_1",
											type: "function",
											function: { name: "bash", arguments: '{"cmd":"ls"}' },
										},
									],
								},
								finish_reason: "tool_calls",
							},
						],
						usage: {
							prompt_tokens: 20,
							completion_tokens: 10,
							total_tokens: 30,
						},
					});
				}
				return mockResponse({});
			},
		);

		try {
			const result = await queryFusionMlx({
				model: "deepseek-coder",
				messages: [{ role: "user", content: "Run ls" }],
				tools: [
					{
						name: "bash",
						description: "Run a command",
						input_schema: {
							type: "object",
							properties: { cmd: { type: "string" } },
						},
					},
				],
			});
			expect(result.content).toHaveLength(1);
			expect(result.content[0]).toHaveProperty("type", "tool_use");
			expect(result.stop_reason).toBe("tool_use");
		} finally {
			mockFetch.mockRestore();
		}
	});

	it("should include system prompt in request", async () => {
		let requestBody = "";
		const mockFetch = spyOn(globalThis, "fetch").mockImplementation(
			async (url, init) => {
				if (String(url).includes("/v1/chat/completions")) {
					requestBody = (init as RequestInit).body as string;
					return mockResponse({
						id: "chatcmpl-789",
						object: "chat.completion",
						created: 102,
						model: "test",
						choices: [
							{
								index: 0,
								message: { role: "assistant", content: "OK" },
								finish_reason: "stop",
							},
						],
						usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
					});
				}
				return mockResponse({});
			},
		);

		try {
			await queryFusionMlx({
				model: "test",
				messages: [{ role: "user", content: "Hi" }],
				system: "You are a helpful assistant.",
			});
			const body = JSON.parse(requestBody);
			expect(body.messages[0].role).toBe("system");
			expect(body.messages[0].content).toBe("You are a helpful assistant.");
		} finally {
			mockFetch.mockRestore();
		}
	});

	it("should throw on API error", async () => {
		const mockFetch = spyOn(globalThis, "fetch").mockImplementation(
			async (url) => {
				if (String(url).includes("/v1/chat/completions")) {
					return new Response("Internal error", { status: 500 });
				}
				return mockResponse({});
			},
		);

		try {
			await queryFusionMlx({
				model: "test",
				messages: [{ role: "user", content: "Hi" }],
			});
			expect(true).toBe(false); // Should not reach here
		} catch (error) {
			expect((error as Error).message).toContain("Fusion-MLX API error");
			expect((error as Error).message).toContain("500");
		} finally {
			mockFetch.mockRestore();
		}
	});

	it("should handle network failure", async () => {
		const mockFetch = spyOn(globalThis, "fetch").mockImplementation(
			async () => {
				throw new Error("fetch failed");
			},
		);

		try {
			await queryFusionMlx({
				model: "test",
				messages: [{ role: "user", content: "Hi" }],
			});
			expect(true).toBe(false);
		} catch (error) {
			expect((error as Error).message).toContain("fetch failed");
		} finally {
			mockFetch.mockRestore();
		}
	});

	it("should work with anthropic-style messages (image content)", async () => {
		let requestBody = "";
		const mockFetch = spyOn(globalThis, "fetch").mockImplementation(
			async (url, init) => {
				if (String(url).includes("/v1/chat/completions")) {
					requestBody = (init as RequestInit).body as string;
					return mockResponse({
						id: "chatcmpl-img",
						object: "chat.completion",
						created: 200,
						model: "test",
						choices: [
							{
								index: 0,
								message: { role: "assistant", content: "I see an image" },
								finish_reason: "stop",
							},
						],
						usage: {
							prompt_tokens: 50,
							completion_tokens: 10,
							total_tokens: 60,
						},
					});
				}
				return mockResponse({});
			},
		);

		try {
			await queryFusionMlx({
				model: "test",
				messages: [
					{
						role: "user",
						content: [
							{ type: "text", text: "Describe this image" },
							{
								type: "image",
								source: {
									type: "base64",
									media_type: "image/png",
									data: "abc123",
								},
							},
						],
					},
				],
			});
			const body = JSON.parse(requestBody);
			expect(body.messages[0].content).toBeInstanceOf(Array);
			expect(body.messages[0].content[0].type).toBe("text");
			expect(body.messages[0].content[1].type).toBe("image_url");
		} finally {
			mockFetch.mockRestore();
		}
	});
});

// ─── getFusionMlxEmbeddings ───────────────────────────────────

describe("getFusionMlxEmbeddings", () => {
	it("should return embeddings for a single string", async () => {
		const mockFetch = spyOn(globalThis, "fetch").mockImplementation(
			async (url) => {
				if (String(url).includes("/v1/embeddings")) {
					return mockResponse({
						object: "list",
						data: [
							{ object: "embedding", index: 0, embedding: [0.1, 0.2, 0.3] },
						],
						model: "default",
						usage: { prompt_tokens: 2, total_tokens: 2 },
					});
				}
				return mockResponse({});
			},
		);

		try {
			const result = await getFusionMlxEmbeddings("Hello world");
			expect(result).toHaveLength(1);
			expect(result[0]).toEqual([0.1, 0.2, 0.3]);
		} finally {
			mockFetch.mockRestore();
		}
	});

	it("should return embeddings for array input", async () => {
		const mockFetch = spyOn(globalThis, "fetch").mockImplementation(
			async (url) => {
				if (String(url).includes("/v1/embeddings")) {
					return mockResponse({
						object: "list",
						data: [
							{ object: "embedding", index: 0, embedding: [0.1, 0.2] },
							{ object: "embedding", index: 1, embedding: [0.3, 0.4] },
						],
						model: "default",
						usage: { prompt_tokens: 4, total_tokens: 4 },
					});
				}
				return mockResponse({});
			},
		);

		try {
			const result = await getFusionMlxEmbeddings(["Hello", "World"]);
			expect(result).toHaveLength(2);
			expect(result[1]).toEqual([0.3, 0.4]);
		} finally {
			mockFetch.mockRestore();
		}
	});

	it("should throw on error", async () => {
		const mockFetch = spyOn(globalThis, "fetch").mockImplementation(
			async (url) => {
				if (String(url).includes("/v1/embeddings")) {
					return new Response("Error", { status: 500 });
				}
				return mockResponse({});
			},
		);

		try {
			await getFusionMlxEmbeddings("test");
			expect(true).toBe(false);
		} catch (error) {
			expect((error as Error).message).toContain("Fusion-MLX embeddings error");
		} finally {
			mockFetch.mockRestore();
		}
	});
});

// ─── shouldUseFusionMlx ───────────────────────────────────────

describe("shouldUseFusionMlx", () => {
	beforeEach(() => {
		delete process.env.FUSION_MLX_ENABLED;
		delete process.env.FUSION_MLX_DISABLED;
		delete process.env.FUSION_MLX_AUTO;
	});

	it("should return true when FUSION_MLX_ENABLED is set", () => {
		process.env.FUSION_MLX_ENABLED = "1";
		expect(shouldUseFusionMlx()).toBe(true);
	});

	it("should return false when FUSION_MLX_DISABLED is set", () => {
		process.env.FUSION_MLX_DISABLED = "1";
		expect(shouldUseFusionMlx()).toBe(false);
	});

	it("should return true in auto mode with no API key", () => {
		process.env.FUSION_MLX_AUTO = "1";
		delete process.env.FUSION_CLIENT_KEY;
		expect(shouldUseFusionMlx()).toBe(true);
	});

	it("should return false in auto mode with API key", () => {
		process.env.FUSION_MLX_AUTO = "1";
		process.env.FUSION_CLIENT_KEY = "sk-test";
		expect(shouldUseFusionMlx()).toBe(false);
	});

	it("should return false by default", () => {
		delete process.env.FUSION_CLIENT_KEY;
		expect(shouldUseFusionMlx()).toBe(false);
	});
});

// ─── getDefaultMlxModel ───────────────────────────────────────

describe("getDefaultMlxModel", () => {
	beforeEach(() => {
		delete process.env.FUSION_MLX_MODEL;
	});

	it("should return null when not set", () => {
		expect(getDefaultMlxModel()).toBeNull();
	});

	it("should return FUSION_MLX_MODEL when set", () => {
		process.env.FUSION_MLX_MODEL = "qwen2.5-coder";
		expect(getDefaultMlxModel()).toBe("qwen2.5-coder");
	});
});

// ─── createFusionMlxFetch ─────────────────────────────────────

describe("createFusionMlxFetch", () => {
	it("should return a function", () => {
		const fetchFn = createFusionMlxFetch("test-model");
		expect(typeof fetchFn).toBe("function");
	});

	it("should proxy non-messages requests to global fetch", async () => {
		const fetchFn = createFusionMlxFetch("test-model");
		let calledUrl = "";
		const mockFetch = spyOn(globalThis, "fetch").mockImplementation(
			async (url) => {
				calledUrl = String(url);
				return mockResponse({ ok: true });
			},
		);

		try {
			const res = await fetchFn("https://example.com/api", { method: "GET" });
			expect(calledUrl).toBe("https://example.com/api");
			expect(res.ok).toBe(true);
		} finally {
			mockFetch.mockRestore();
		}
	});

	it("should intercept /v1/messages requests", async () => {
		const fetchFn = createFusionMlxFetch("test-model");

		// Mock the underlying fetch that the adapter calls
		const mockFetch = spyOn(globalThis, "fetch").mockImplementation(
			async (url, _init) => {
				const urlStr = String(url);
				if (urlStr.includes("/v1/chat/completions")) {
					return mockResponse({
						id: "chatcmpl-fetch",
						object: "chat.completion",
						created: 100,
						model: "test-model",
						choices: [
							{
								index: 0,
								message: { role: "assistant", content: "Fetch result" },
								finish_reason: "stop",
							},
						],
						usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
					});
				}
				return mockResponse({});
			},
		);

		try {
			const res = await fetchFn("http://localhost/v1/messages", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"anthropic-version": "2023-06-01",
				},
				body: JSON.stringify({
					model: "test-model",
					messages: [{ role: "user", content: "Hello" }],
					max_tokens: 100,
				}),
			});
			expect(res.status).toBe(200);
			const data = await res.json();
			expect(data.type).toBe("message");
			expect(data.content[0].text).toBe("Fetch result");
		} finally {
			mockFetch.mockRestore();
		}
	});

	it("should handle API errors from /v1/messages", async () => {
		const fetchFn = createFusionMlxFetch("test-model");

		const mockFetch = spyOn(globalThis, "fetch").mockImplementation(
			async (url) => {
				if (String(url).includes("/v1/chat/completions")) {
					return new Response("Service unavailable", { status: 503 });
				}
				return mockResponse({});
			},
		);

		try {
			const res = await fetchFn("http://localhost/v1/messages", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					model: "test",
					messages: [{ role: "user", content: "Hi" }],
				}),
			});
			expect(res.status).toBe(503);
			const data = await res.json();
			expect(data.type).toBe("error");
		} finally {
			mockFetch.mockRestore();
		}
	});

	it("should handle streaming via /v1/messages with stream=true", async () => {
		const fetchFn = createFusionMlxFetch("test-model");

		const mockFetch = spyOn(globalThis, "fetch").mockImplementation(
			async (url, init) => {
				if (String(url).includes("/v1/chat/completions")) {
					const body = JSON.parse((init as RequestInit).body as string);
					expect(body.stream).toBe(true);
					return mockSSEResponse([
						'data: {"id":"x","object":"chat.completion.chunk","created":1,"model":"test","choices":[{"index":0,"delta":{"content":"Hi"},"finish_reason":null}]}',
						"data: [DONE]",
					]);
				}
				return mockResponse({});
			},
		);

		try {
			const res = await fetchFn("http://localhost/v1/messages", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					model: "test",
					messages: [{ role: "user", content: "Hi" }],
					stream: true,
				}),
			});
			expect(res.status).toBe(200);
			expect(res.headers.get("content-type")).toBe("text/event-stream");
			const text = await res.text();
			expect(text).toContain("event: message_start");
			expect(text).toContain("event: message_stop");
		} finally {
			mockFetch.mockRestore();
		}
	});

	// ─── #224 native tool_calls path ──────────────────────────
	// 回归: 之前对支持结构化输出的模型自动注入 response_format(json_schema
	// "agent_decision"), 强制每轮(含最终回答)输出 {"thinking","call"} 内容,
	// 且无任何代码把它解析回 tool_use → agentic loop 从不执行工具。
	// 现在: tools 走原生 tool_calls(engine grammar), 不注入 response_format。

	it("#224: tools present → mlxBody carries tools and NO auto-injected response_format", async () => {
		const fetchFn = createFusionMlxFetch("test-model");
		let capturedBody: Record<string, unknown> | undefined;
		const mockFetch = spyOn(globalThis, "fetch").mockImplementation(
			async (url, init) => {
				const urlStr = String(url);
				if (urlStr.includes("/v1/chat/completions")) {
					capturedBody = JSON.parse((init as RequestInit).body as string);
					return mockResponse({
						id: "chatcmpl-tools",
						object: "chat.completion",
						created: 100,
						model: "test-model",
						choices: [
							{
								index: 0,
								message: { role: "assistant", content: "" },
								finish_reason: "stop",
							},
						],
						usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
					});
				}
				return mockResponse({});
			},
		);

		try {
			const res = await fetchFn("http://localhost/v1/messages", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"anthropic-version": "2023-06-01",
				},
				body: JSON.stringify({
					model: "test-model",
					messages: [{ role: "user", content: "Hi" }],
					max_tokens: 100,
					tools: [
						{
							name: "Read",
							description: "Read a file",
							input_schema: {
								type: "object",
								properties: { file_path: { type: "string" } },
								required: ["file_path"],
							},
						},
					],
				}),
			});
			expect(res.status).toBe(200);
			expect(capturedBody).toBeDefined();
			const body = capturedBody as Record<string, unknown>;
			expect(body.tools).toBeArray();
			expect((body.tools as Array<unknown>).length).toBe(1);
			expect(body.response_format).toBeUndefined();
		} finally {
			mockFetch.mockRestore();
		}
	});

	it("#224: caller-provided response_format still passes through", async () => {
		const fetchFn = createFusionMlxFetch("test-model");
		let capturedBody: Record<string, unknown> | undefined;
		const mockFetch = spyOn(globalThis, "fetch").mockImplementation(
			async (url, init) => {
				const urlStr = String(url);
				if (urlStr.includes("/v1/chat/completions")) {
					capturedBody = JSON.parse((init as RequestInit).body as string);
					return mockResponse({
						id: "chatcmpl-rf",
						object: "chat.completion",
						created: 100,
						model: "test-model",
						choices: [
							{
								index: 0,
								message: { role: "assistant", content: "ok" },
								finish_reason: "stop",
							},
						],
						usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
					});
				}
				return mockResponse({});
			},
		);

		try {
			const res = await fetchFn("http://localhost/v1/messages", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"anthropic-version": "2023-06-01",
				},
				body: JSON.stringify({
					model: "test-model",
					messages: [{ role: "user", content: "Hi" }],
					max_tokens: 100,
					response_format: { type: "json_object" },
				}),
			});
			expect(res.status).toBe(200);
			expect(capturedBody?.response_format).toEqual({ type: "json_object" });
		} finally {
			mockFetch.mockRestore();
		}
	});

	// ─── item 15(a) MLX OOM gc-retry ──────────────────────────
	// OOM 撞顶 → requestMlxGC (POST /api/v1/gc) → 成功则重发同上下文一次,
	// 成功转正常响应路径; gc 失败/重发仍失败 → fallback x-should-retry:false。

	it("item15a: OOM → gc 成功 + 重发成功 → 返回 200 正常响应", async () => {
		const fetchFn = createFusionMlxFetch("test-model");
		let chatCallCount = 0;
		const mockFetch = spyOn(globalThis, "fetch").mockImplementation(
			async (url) => {
				const urlStr = String(url);
				if (urlStr.includes("/api/v1/gc")) {
					return mockResponse({
						mem_before: 8000,
						mem_after: 3000,
						freed: 5000,
					});
				}
				if (urlStr.includes("/v1/chat/completions")) {
					chatCallCount++;
					if (chatCallCount === 1) {
						// 首次 OOM 撞顶
						return new Response("memory limit exceeded: Reduce context size", {
							status: 500,
						});
					}
					// gc 后重发成功
					return mockResponse({
						id: "oom-recover",
						object: "chat.completion",
						created: 100,
						model: "test-model",
						choices: [
							{
								index: 0,
								message: { role: "assistant", content: "recovered" },
								finish_reason: "stop",
							},
						],
						usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
					});
				}
				return mockResponse({});
			},
		);

		try {
			const res = await fetchFn("http://localhost/v1/messages", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					model: "test",
					messages: [{ role: "user", content: "Hi" }],
				}),
			});
			expect(res.status).toBe(200);
			const data = await res.json();
			expect(data.type).toBe("message");
			expect(data.content[0].text).toBe("recovered");
			expect(chatCallCount).toBe(2); // 首次 OOM + gc 后重发
		} finally {
			mockFetch.mockRestore();
		}
	});

	it("item15a: OOM → gc 失败 → fallback x-should-retry:false", async () => {
		const fetchFn = createFusionMlxFetch("test-model");
		let chatCallCount = 0;
		const mockFetch = spyOn(globalThis, "fetch").mockImplementation(
			async (url) => {
				const urlStr = String(url);
				if (urlStr.includes("/api/v1/gc")) {
					return new Response("gc failed", { status: 500 });
				}
				if (urlStr.includes("/v1/chat/completions")) {
					chatCallCount++;
					return new Response("memory limit exceeded", { status: 500 });
				}
				return mockResponse({});
			},
		);

		try {
			const res = await fetchFn("http://localhost/v1/messages", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					model: "test",
					messages: [{ role: "user", content: "Hi" }],
				}),
			});
			expect(res.status).toBe(500);
			expect(res.headers.get("x-should-retry")).toBe("false");
			const data = await res.json();
			expect(data.type).toBe("error");
			expect(chatCallCount).toBe(1); // gc 失败, 不重发
		} finally {
			mockFetch.mockRestore();
		}
	});

	it("item15a: OOM → gc 成功但重发仍 OOM → fallback x-should-retry:false", async () => {
		const fetchFn = createFusionMlxFetch("test-model");
		let chatCallCount = 0;
		const mockFetch = spyOn(globalThis, "fetch").mockImplementation(
			async (url) => {
				const urlStr = String(url);
				if (urlStr.includes("/api/v1/gc")) {
					return mockResponse({
						mem_before: 8000,
						mem_after: 6000,
						freed: 2000,
					});
				}
				if (urlStr.includes("/v1/chat/completions")) {
					chatCallCount++;
					return new Response("memory limit exceeded: Reduce context size", {
						status: 500,
					});
				}
				return mockResponse({});
			},
		);

		try {
			const res = await fetchFn("http://localhost/v1/messages", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					model: "test",
					messages: [{ role: "user", content: "Hi" }],
				}),
			});
			expect(res.status).toBe(500);
			expect(res.headers.get("x-should-retry")).toBe("false");
			expect(chatCallCount).toBe(2); // 首次 OOM + gc 后重发仍 OOM
		} finally {
			mockFetch.mockRestore();
		}
	});

	it("item15a: OOM 重发抛异常 → fallback x-should-retry:false (不传播异常)", async () => {
		const fetchFn = createFusionMlxFetch("test-model");
		let chatCallCount = 0;
		const mockFetch = spyOn(globalThis, "fetch").mockImplementation(
			async (url) => {
				const urlStr = String(url);
				if (urlStr.includes("/api/v1/gc")) {
					return mockResponse({
						mem_before: 8000,
						mem_after: 6000,
						freed: 2000,
					});
				}
				if (urlStr.includes("/v1/chat/completions")) {
					chatCallCount++;
					if (chatCallCount === 1) {
						return new Response("memory limit exceeded", { status: 500 });
					}
					throw new Error("connection reset on retry");
				}
				return mockResponse({});
			},
		);

		try {
			const res = await fetchFn("http://localhost/v1/messages", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					model: "test",
					messages: [{ role: "user", content: "Hi" }],
				}),
			});
			expect(res.status).toBe(500);
			expect(res.headers.get("x-should-retry")).toBe("false");
			expect(chatCallCount).toBe(2); // 首次 OOM + 重发抛异常
		} finally {
			mockFetch.mockRestore();
		}
	});

	it("item15a: 非 OOM 错误 → 不调 gc, 既有行为不变 (无 x-should-retry)", async () => {
		const fetchFn = createFusionMlxFetch("test-model");
		let gcCalled = false;
		const mockFetch = spyOn(globalThis, "fetch").mockImplementation(
			async (url) => {
				const urlStr = String(url);
				if (urlStr.includes("/api/v1/gc")) {
					gcCalled = true;
					return mockResponse({ freed: 0 });
				}
				if (urlStr.includes("/v1/chat/completions")) {
					return new Response("internal server error", { status: 500 });
				}
				return mockResponse({});
			},
		);

		try {
			const res = await fetchFn("http://localhost/v1/messages", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					model: "test",
					messages: [{ role: "user", content: "Hi" }],
				}),
			});
			expect(res.status).toBe(500);
			expect(res.headers.get("x-should-retry")).toBeNull();
			expect(gcCalled).toBe(false); // 非 OOM 不触发 gc
		} finally {
			mockFetch.mockRestore();
		}
	});

	// ─── P3-1 (audit 0901): retry-delay abort listener leak ───
	// 连接错误触发 mlxFetchWithRetry 重试延迟路径 (line 466-486)。timer 正常 resolve
	// 时, 之前注册的 abort 监听器 ({ once:true } 仅 abort 触发自移除) 残留在 signal 上
	// → 复用/长寿命 signal 每 retry 累一监听器 + 闭包, O(n) 泄漏。修复 = finally 显式
	// removeEventListener。此测试用 spy 计 add/remove, 断言净残留 = 0。
	it("P3-1: connection retry 不在 signal 上残留 abort 监听器", async () => {
		const fetchFn = createFusionMlxFetch("test-model");
		const ac = new AbortController();
		let chatCallCount = 0;
		const mockFetch = spyOn(globalThis, "fetch").mockImplementation(
			async (url) => {
				const urlStr = String(url);
				if (urlStr.includes("/v1/chat/completions")) {
					chatCallCount++;
					if (chatCallCount === 1) {
						// 首次连接错误 → 触发重试延迟路径
						throw new Error("fetch failed: ECONNREFUSED");
					}
					// 重试成功
					return mockResponse({
						id: "retry-ok",
						object: "chat.completion",
						created: 100,
						model: "test-model",
						choices: [
							{
								index: 0,
								message: { role: "assistant", content: "ok" },
								finish_reason: "stop",
							},
						],
						usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
					});
				}
				return mockResponse({});
			},
		);
		// Spy add/removeEventListener 计净残留 abort 监听器
		let netListeners = 0;
		const addSpy = spyOn(ac.signal, "addEventListener").mockImplementation(
			(type: string, listener: EventListenerOrEventListenerObject) => {
				if (type === "abort") netListeners++;
				return EventTarget.prototype.addEventListener.call(
					ac.signal,
					type,
					listener,
				);
			},
		);
		const removeSpy = spyOn(
			ac.signal,
			"removeEventListener",
		).mockImplementation(
			(type: string, listener: EventListenerOrEventListenerObject) => {
				if (type === "abort") netListeners--;
				return EventTarget.prototype.removeEventListener.call(
					ac.signal,
					type,
					listener,
				);
			},
		);

		try {
			const res = await fetchFn("http://localhost/v1/messages", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					model: "test",
					messages: [{ role: "user", content: "Hi" }],
				}),
				signal: ac.signal,
			});
			expect(res.status).toBe(200);
			expect(chatCallCount).toBe(2); // 首次连接错误 + 重试成功
			// P3-1 核心: add/remove 配平, signal 上无残留 abort 监听器
			expect(netListeners).toBe(0);
		} finally {
			mockFetch.mockRestore();
			addSpy.mockRestore();
			removeSpy.mockRestore();
		}
	});
});

// ─── max_tokens clamp (eval gate) ─────────────────────────────
// Engine rejects requests whose prompt + max_tokens exceed its context
// window (400 context_length_exceeded). The adapter must clamp the
// caller's max_tokens to the engine-declared max_output_tokens.

describe("max_tokens clamp to engine capabilities", () => {
	beforeEach(() => {
		clearMlxCapabilitiesCache();
	});

	function mockModels(maxOutputTokens: number): Response {
		return mockResponse({
			object: "list",
			data: [
				{
					id: "test-8b-model",
					max_output_tokens: maxOutputTokens,
					context_length: 40960,
				},
			],
		});
	}

	function mockCompletion(model: string): Response {
		return mockResponse({
			id: "chatcmpl-clamp",
			object: "chat.completion",
			created: 100,
			model,
			choices: [
				{
					index: 0,
					message: { role: "assistant", content: "ok" },
					finish_reason: "stop",
				},
			],
			usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
		});
	}

	it("queryFusionMlx clamps caller max_tokens to engine max_output_tokens", async () => {
		let sentMaxTokens: number | undefined;
		const mockFetch = spyOn(globalThis, "fetch").mockImplementation(
			async (url, init) => {
				const urlStr = String(url);
				if (urlStr.includes("/v1/models")) {
					return mockModels(8192);
				}
				if (urlStr.includes("/v1/chat/completions")) {
					const body = JSON.parse((init as RequestInit).body as string);
					sentMaxTokens = body.max_tokens;
					return mockCompletion("test-8b-model");
				}
				return mockResponse({});
			},
		);

		try {
			await queryFusionMlx({
				model: "test-8b-model",
				messages: [{ role: "user", content: "Hi" }],
				max_tokens: 64000,
			});
			expect(sentMaxTokens).toBe(8192);
		} finally {
			mockFetch.mockRestore();
		}
	});

	it("queryFusionMlx keeps caller max_tokens below the engine budget", async () => {
		let sentMaxTokens: number | undefined;
		const mockFetch = spyOn(globalThis, "fetch").mockImplementation(
			async (url, init) => {
				const urlStr = String(url);
				if (urlStr.includes("/v1/models")) {
					return mockModels(8192);
				}
				if (urlStr.includes("/v1/chat/completions")) {
					const body = JSON.parse((init as RequestInit).body as string);
					sentMaxTokens = body.max_tokens;
					return mockCompletion("test-8b-model");
				}
				return mockResponse({});
			},
		);

		try {
			await queryFusionMlx({
				model: "test-8b-model",
				messages: [{ role: "user", content: "Hi" }],
				max_tokens: 1024,
			});
			expect(sentMaxTokens).toBe(1024);
		} finally {
			mockFetch.mockRestore();
		}
	});

	it("streamFusionMlx clamps caller max_tokens as well", async () => {
		let sentMaxTokens: number | undefined;
		const mockFetch = spyOn(globalThis, "fetch").mockImplementation(
			async (url, init) => {
				const urlStr = String(url);
				if (urlStr.includes("/v1/models")) {
					return mockModels(8192);
				}
				if (urlStr.includes("/v1/chat/completions")) {
					const body = JSON.parse((init as RequestInit).body as string);
					sentMaxTokens = body.max_tokens;
					return mockSSEResponse([
						'data: {"id":"x","object":"chat.completion.chunk","created":1,"model":"test-8b-model","choices":[{"index":0,"delta":{"content":"Hi"},"finish_reason":null}]}',
						"data: [DONE]",
					]);
				}
				return mockResponse({});
			},
		);

		try {
			for await (const _event of streamFusionMlx({
				model: "test-8b-model",
				messages: [{ role: "user", content: "Hi" }],
				max_tokens: 64000,
			})) {
				break;
			}
			expect(sentMaxTokens).toBe(8192);
		} finally {
			mockFetch.mockRestore();
		}
	});
});
