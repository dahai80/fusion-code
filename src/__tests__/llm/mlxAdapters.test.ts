// #389 Gate B/C eval-gate plumbing: FUSION_CODE_ADAPTERS env must add the
// `adapters` field (LoRA adapter path) to the /v1/chat/completions payload;
// unset env must leave the payload byte-identical (no adapters key).
// Same seam as mlxCacheControl.test.ts: intercept createFusionMlxFetch POST.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	_resetOriginalFetch,
	clearMlxCapabilitiesCache,
	createFusionMlxFetch,
} from "../../services/api/index.js";

type CapturedBody = Record<string, unknown>;

function mlxOkResponse(): Response {
	return new Response(
		JSON.stringify({
			id: "chatcmpl-test",
			object: "chat.completion",
			created: 0,
			model: "Qwen--Qwen3-8B",
			choices: [
				{
					index: 0,
					message: { role: "assistant", content: "ok" },
					finish_reason: "stop",
				},
			],
			usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 },
		}),
		{ status: 200, headers: { "content-type": "application/json" } },
	);
}

function emptyModelsResponse(): Response {
	return new Response(JSON.stringify({ object: "list", data: [] }), {
		status: 200,
		headers: { "content-type": "application/json" },
	});
}

function installMockFetch(onChat: (body: CapturedBody) => void): () => void {
	const origFetch = globalThis.fetch;
	globalThis.fetch = (async (
		input: RequestInfo | URL,
		init?: RequestInit,
	): Promise<Response> => {
		const url = input instanceof Request ? input.url : String(input);
		if (url.includes("/v1/models")) {
			return emptyModelsResponse();
		}
		if (url.includes("/v1/chat/completions")) {
			const raw = init?.body ? JSON.parse(init.body as string) : {};
			onChat(raw as CapturedBody);
			return mlxOkResponse();
		}
		return new Response(JSON.stringify({}), { status: 200 });
	}) as typeof fetch;
	return () => {
		globalThis.fetch = origFetch;
	};
}

async function postMessages(): Promise<CapturedBody> {
	let captured: CapturedBody = {};
	const restore = installMockFetch((b) => {
		captured = b;
	});
	try {
		const fetchFn = createFusionMlxFetch("qwen3-8b");
		await fetchFn("http://127.0.0.1:11432/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				stream: false,
				max_tokens: 16,
				messages: [{ role: "user", content: "hi" }],
			}),
		});
	} finally {
		restore();
	}
	return captured;
}

beforeEach(() => {
	_resetOriginalFetch();
	clearMlxCapabilitiesCache();
	delete process.env.FUSION_CODE_ADAPTERS;
});

afterEach(() => {
	_resetOriginalFetch();
	clearMlxCapabilitiesCache();
	delete process.env.FUSION_CODE_ADAPTERS;
});

describe("FUSION_CODE_ADAPTERS eval-gate plumbing (#389)", () => {
	test("env set → adapters field in chat payload", async () => {
		process.env.FUSION_CODE_ADAPTERS =
			"/Users/dahai/.fusion-mlx/adapters/Qwen--Qwen3-8B/adapt-round1-dpo-8b";
		const body = await postMessages();
		expect(body.adapters).toBe(
			"/Users/dahai/.fusion-mlx/adapters/Qwen--Qwen3-8B/adapt-round1-dpo-8b",
		);
	});

	test("env unset → no adapters key (byte-identical payload)", async () => {
		const body = await postMessages();
		expect("adapters" in body).toBe(false);
	});

	test("env whitespace-only → no adapters key", async () => {
		process.env.FUSION_CODE_ADAPTERS = "   ";
		const body = await postMessages();
		expect("adapters" in body).toBe(false);
	});
});
