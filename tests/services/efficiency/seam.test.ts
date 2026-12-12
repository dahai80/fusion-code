// streamViaSeam-level coverage (issue #512): dispatch-failure settlement,
// pre-dispatch rejection, and the default-off byte-identical passthrough
// branch. The HTTP boundary is a real local Bun.serve (no mock.module —
// bun's mock registry is process-global and leaks across test files), and
// the efficiency hooks run for real against a tmpdir NDJSON sink.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetEfficiencyStateForTests } from "../../../src/services/efficiency/identity.js";

const IDENTITY = JSON.stringify({
	tenant: "t-test",
	work_item_id: "W-512",
	attempt_id: "a1",
	executor_role: "worker",
	balance_max_compute_tokens: 100000,
});

let sinkDir: string;
let sinkPath: string;
let server: ReturnType<typeof Bun.serve> | null = null;
let serverUrl = "";
let lastRequestBody = "";
let serverMode: "sse" | "error" = "sse";
const savedEnv: Record<string, string | undefined> = {};
// getUserAgent reads build-time MACRO.VERSION; in unbundled tests the bare
// identifier falls back to globalThis — provide it (issue #512).
const globalWithMacro = globalThis as unknown as {
	MACRO?: { VERSION: string };
};
const ENV_KEYS = [
	"FUSION_TASK_IDENTITY",
	"FUSION_CODE_EFFICIENCY_SINK",
	"FUSION_TASK_TURN_ID",
	"FUSION_BASE_URL",
	"FUSION_CLIENT_KEY",
	"FUSION_MLX_DISABLED",
	"FUSION_MLX_ENABLED",
	"FUSION_MLX_BASE_URL",
	"FUSION_GATEWAY_URL",
	"FUSION_GATEWAY_ENABLED",
];

const SSE_BODY =
	'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":12,"output_tokens":1}}}\n\n' +
	'event: message_stop\ndata: {"type":"message_stop"}\n\n';

beforeEach(async () => {
	for (const k of ENV_KEYS) {
		savedEnv[k] = process.env[k];
	}
	sinkDir = await mkdtemp(join(tmpdir(), "eff-seam-512-"));
	sinkPath = join(sinkDir, "records.jsonl");
	process.env.FUSION_TASK_IDENTITY = IDENTITY;
	process.env.FUSION_CODE_EFFICIENCY_SINK = sinkPath;
	process.env.FUSION_MLX_DISABLED = "1";
	process.env.FUSION_CLIENT_KEY = "sk-ant-test";
	delete process.env.FUSION_TASK_TURN_ID;
	lastRequestBody = "";
	serverMode = "sse";
	globalWithMacro.MACRO = { VERSION: "test-512" };
	server = Bun.serve({
		port: 0,
		fetch: async (req) => {
			lastRequestBody = await req.text();
			if (serverMode === "error") {
				return new Response("boom", { status: 503 });
			}
			return new Response(SSE_BODY, {
				status: 200,
				headers: {
					"content-type": "text/event-stream",
					"request-id": "gw-req",
				},
			});
		},
	});
	serverUrl = `http://127.0.0.1:${server.port}`;
	process.env.FUSION_BASE_URL = serverUrl;
	resetEfficiencyStateForTests();
});

afterEach(async () => {
	resetEfficiencyStateForTests();
	server?.stop(true);
	server = null;
	delete globalWithMacro.MACRO;
	for (const k of ENV_KEYS) {
		if (savedEnv[k] === undefined) delete process.env[k];
		else process.env[k] = savedEnv[k];
	}
	await rm(sinkDir, { recursive: true, force: true });
});

async function sinkLines(): Promise<Record<string, unknown>[]> {
	try {
		const raw = await readFile(sinkPath, "utf8");
		return raw
			.split("\n")
			.filter((l) => l.trim())
			.map((l) => JSON.parse(l) as Record<string, unknown>);
	} catch {
		return [];
	}
}

// Poll the sink until the expected record kind lands (emitBreakReport runs
// a dynamic import + git subprocess on the reject path) — issue #513 seam.
async function pollSink(kind: string, timeoutMs = 5000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if ((await sinkLines()).some((l) => l.kind === kind)) return;
		await new Promise((r) => setTimeout(r, 50));
	}
}

async function importSeam() {
	return import("../../../src/services/llm/seam.js");
}

describe("streamViaSeam (issue #512)", () => {
	test("default-off: identity absent = passthrough stream, no sink writes", async () => {
		delete process.env.FUSION_TASK_IDENTITY;
		resetEfficiencyStateForTests();
		const { streamViaSeam } = await importSeam();
		const result = await streamViaSeam(
			{
				messages: [{ type: "user", message: { content: "hi" } }],
				max_tokens: 64,
			},
			new AbortController().signal,
			"claude-3-5-haiku",
		);
		expect(result.requestId).toBe("gw-req");
		const parts = [];
		for await (const part of result.stream) {
			parts.push(part);
		}
		expect(parts.length).toBeGreaterThan(0);
		// max_tokens untouched (no budget plan mutation).
		const body = JSON.parse(lastRequestBody) as Record<string, unknown>;
		expect(body.max_tokens).toBe(64);
		expect(await sinkLines()).toHaveLength(0);
	});

	test("reject before dispatch: throws, break report lands in sink", async () => {
		process.env.FUSION_TASK_IDENTITY = JSON.stringify({
			tenant: "t-test",
			work_item_id: "W-512",
			balance_max_compute_tokens: 10,
		});
		resetEfficiencyStateForTests();
		const { streamViaSeam } = await importSeam();
		let threw: unknown = null;
		try {
			await streamViaSeam(
				{
					messages: [{ type: "user", message: { content: "x".repeat(20000) } }],
					max_tokens: 4096,
				},
				new AbortController().signal,
				"claude-3-5-haiku",
			);
		} catch (error) {
			threw = error;
		}
		expect(String(threw)).toContain("dispatch rejected");
		await pollSink("attempt_terminal");
		const rec = (await sinkLines()).find((l) => l.kind === "attempt_terminal");
		expect(rec).toBeTruthy();
	});

	test("dispatch failure: settles incomplete with known lower bound", async () => {
		serverMode = "error";
		const { streamViaSeam } = await importSeam();
		let threw: unknown = null;
		try {
			await streamViaSeam(
				{
					messages: [{ type: "user", message: { content: "hi" } }],
					max_tokens: 64,
				},
				new AbortController().signal,
				"claude-3-5-haiku",
			);
		} catch (error) {
			threw = error;
		}
		expect(String(threw)).toContain("503");
		await pollSink("settlement");
		const rec = (await sinkLines()).find((l) => l.kind === "settlement");
		expect(rec?.status).toBe("incomplete");
		const metrics = rec?.metrics as Record<string, number>;
		expect(metrics.uncached_input).toBe(0);
		expect(metrics.effective_compute).toBe(0);
	});

	test("success path settles on the final frame", async () => {
		const { streamViaSeam } = await importSeam();
		const result = await streamViaSeam(
			{
				messages: [{ type: "user", message: { content: "hi" } }],
				max_tokens: 64,
			},
			new AbortController().signal,
			"claude-3-5-haiku",
		);
		const parts = [];
		for await (const part of result.stream) {
			parts.push(part);
		}
		expect(result.requestId).toBe("gw-req");
		await pollSink("settlement");
		const rec = (await sinkLines()).find((l) => l.kind === "settlement");
		expect(rec?.status).toBe("settled");
	});
});
