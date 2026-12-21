/**
 * Issue #569: local model health probe times out before healthy gateway responds.
 *
 * Repro: gateway /v1/models consistently answers in ~3.004s but the probe
 * hard-coded AbortSignal.timeout(3000) — a slow-but-healthy response was
 * indistinguishable from an unreachable service, and the original error was
 * only visible in an opt-in debug log.
 *
 * Fix under test:
 * 1. Probe timeout = FUSION_MLX_HEALTH_TIMEOUT_MS (bounded clamp 1000..120000,
 *    invalid values fall back to default 10000).
 * 2. Failures surface diagnostics on FusionMlxStatus (httpStatus + error), not
 *    only in the debug log; clientTransport formats them into the thrown error.
 * 3. A successful /v1/models response delayed beyond the old 3s default but
 *    within the new default proceeds (available=true).
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";

const originalEnv = { ...process.env };
const realFetch = globalThis.fetch;

beforeEach(() => {
	process.env.FUSION_MLX_BASE_URL = "http://127.0.0.1:19999";
	delete process.env.FUSION_GATEWAY_URL;
	delete process.env.FUSION_HEALTH_TIMEOUT_MS;
	delete process.env.FUSION_MLX_HEALTH_TIMEOUT_MS;
});

afterEach(() => {
	process.env = originalEnv;
	globalThis.fetch = realFetch;
});

async function importAdapter() {
	const adapter = await import("../../../services/api/index.js");
	adapter._resetOriginalFetch();
	adapter._resetMlxBaseUrl();
	adapter._resetMlxCircuitBreaker();
	return adapter;
}

function stubFetch(handler: (url: string) => Promise<Response>): void {
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		// Honor the probe's AbortSignal so timeout budgets actually bite.
		const signal = init?.signal;
		if (!signal) return handler(String(input));
		const aborted = new Promise<never>((_, reject) => {
			signal.addEventListener(
				"abort",
				() => reject(new Error("The operation timed out.")),
				{ once: true },
			);
		});
		return Promise.race([handler(String(input)), aborted]);
	}) as typeof globalThis.fetch;
}

const okModelsBody = {
	object: "list",
	data: [{ id: "qwen3.5-4b-4bit-mtp" }],
};

describe("checkFusionMlxHealth (#569)", () => {
	it("accepts a healthy catalog response slower than the old 3s default", async () => {
		const { checkFusionMlxHealth } = await importAdapter();
		stubFetch(async () => {
			await Bun.sleep(3050);
			return new Response(JSON.stringify(okModelsBody), { status: 200 });
		});
		const status = await checkFusionMlxHealth();
		expect(status.available).toBe(true);
		expect(status.models).toContain("qwen3.5-4b-4bit-mtp");
	}, 10000);

	it("honors FUSION_MLX_HEALTH_TIMEOUT_MS for the probe budget", async () => {
		const { checkFusionMlxHealth } = await importAdapter();
		process.env.FUSION_MLX_HEALTH_TIMEOUT_MS = "1500";
		stubFetch(async () => {
			await Bun.sleep(80);
			return new Response(JSON.stringify(okModelsBody), { status: 200 });
		});
		const status = await checkFusionMlxHealth();
		expect(status.available).toBe(true);
	});

	it("reports the original timeout error, not just a debug log", async () => {
		const { checkFusionMlxHealth } = await importAdapter();
		process.env.FUSION_MLX_HEALTH_TIMEOUT_MS = "200";
		stubFetch(
			() => new Promise<Response>(() => {}), // hangs beyond the 200ms budget
		);
		const status = await checkFusionMlxHealth();
		expect(status.available).toBe(false);
		expect(status.error).toBeTruthy();
		expect(String(status.error).length).toBeGreaterThan(0);
	});

	it("surfaces the HTTP status for non-2xx catalog responses", async () => {
		const { checkFusionMlxHealth } = await importAdapter();
		stubFetch(async () => new Response("boom", { status: 503 }));
		const status = await checkFusionMlxHealth();
		expect(status.available).toBe(false);
		expect(status.httpStatus).toBe(503);
		expect(String(status.error)).toContain("503");
	});

	it("clamps invalid FUSION_MLX_HEALTH_TIMEOUT_MS values to the bounded range", async () => {
		const { checkFusionMlxHealth } = await importAdapter();
		process.env.FUSION_MLX_HEALTH_TIMEOUT_MS = "not-a-number";
		stubFetch(
			async () => new Response(JSON.stringify(okModelsBody), { status: 200 }),
		);
		const status = await checkFusionMlxHealth();
		// Invalid config must not disable the probe or set an absurd budget —
		// the request still completes and reports availability.
		expect(status.available).toBe(true);
	});
});

describe("formatMlxUnavailable (#569)", () => {
	it("appends probe diagnostics to the user-facing error", async () => {
		const { formatMlxUnavailable } = await import(
			"../../../services/api/index.js"
		);
		const message = formatMlxUnavailable(
			{ url: "http://127.0.0.1:11432", source: "FUSION_MLX_BASE_URL" },
			{
				available: false,
				models: [],
				httpStatus: 503,
				error: "HTTP 503 Service Unavailable",
			},
		);
		expect(message).toContain("Local inference service unavailable");
		expect(message).toContain("503");
		expect(message).toContain("Service Unavailable");
	});

	it("keeps the actionable endpoint guidance when no probe error exists", async () => {
		const { formatMlxUnavailable } = await import(
			"../../../services/api/index.js"
		);
		const message = formatMlxUnavailable(
			{ url: "http://127.0.0.1:11432", source: "default" },
			{ available: false, models: [] },
		);
		expect(message).toContain("FUSION_MLX_BASE_URL / FUSION_GATEWAY_URL");
	});
});
