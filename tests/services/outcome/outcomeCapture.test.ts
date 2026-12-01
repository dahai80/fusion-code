// Outcome capture tests (issue #431):
// 1. Consent gate off (default) → zero events written.
// 2. Consent gate on → simulated session produces correct event classes
//    (accepted / rejected / reverted / edited_after_accept).
// 3. Correlation id passthrough: postMessages captures x-fusion-correlation-id
//    and subsequent events carry it (gateway round-trip, fusion-code side).
// 4. No prompt/completion content in outcome events (schema-fixed fields).

import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from "bun:test";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SdkFetch } from "src/types/messages-protocol.js";
import {
	detectEditAfterAccept,
	exportOutcomes,
	isOutcomeCaptureEnabled,
	recordEditDecision,
	recordOutcomeEvent,
	recordRewind,
	resetOutcomeCaptureForTests,
	setOutcomeCorrelationId,
	settleAcceptedEdits,
} from "src/services/outcome/outcomeCapture.js";

const ENV_KEYS = ["FUSION_CODE_OUTCOME_CAPTURE", "FUSION_CODE_CONFIG_DIR"] as const;
const savedEnv: Record<string, string | undefined> = {};
let testConfigDir = "";

beforeAll(async () => {
	for (const k of ENV_KEYS) {
		savedEnv[k] = process.env[k];
		delete process.env[k];
	}
	testConfigDir = await mkdtemp(join(tmpdir(), "fusion-outcome-test-"));
	process.env.FUSION_CODE_CONFIG_DIR = testConfigDir;
});

afterAll(async () => {
	for (const k of ENV_KEYS) {
		if (savedEnv[k] === undefined) delete process.env[k];
		else process.env[k] = savedEnv[k];
	}
	await rm(testConfigDir, { recursive: true, force: true });
});

beforeEach(async () => {
	// Fresh store per test: outcome files accumulate per UTC date, so without
	// a new config dir earlier tests' events leak into later assertions.
	const prev = testConfigDir;
	testConfigDir = await mkdtemp(join(tmpdir(), "fusion-outcome-test-"));
	process.env.FUSION_CODE_CONFIG_DIR = testConfigDir;
	if (prev) await rm(prev, { recursive: true, force: true });
});

afterEach(() => {
	delete process.env.FUSION_CODE_OUTCOME_CAPTURE;
	delete process.env.FUSION_CODE_CORRELATION_ID;
	resetOutcomeCaptureForTests();
});

async function readAllEvents(): Promise<Array<Record<string, unknown>>> {
	const dir = join(testConfigDir, "outcomes");
	const files = await readdir(dir).catch(() => [] as string[]);
	const out: Array<Record<string, unknown>> = [];
	for (const f of files.filter((x) => x.endsWith(".jsonl")).sort()) {
		const content = await readFile(join(dir, f), "utf-8");
		for (const line of content.split("\n")) {
			if (line.trim()) out.push(JSON.parse(line) as Record<string, unknown>);
		}
	}
	return out;
}

describe("consent gate", () => {
	test("disabled by default — zero events written", async () => {
		await recordEditDecision({
			editId: "tu-1",
			allowed: true,
			path: "/tmp/x.ts",
			source: "permission",
		});
		await recordOutcomeEvent("accepted", "tu-2", { source: "permission" });
		expect(await readAllEvents()).toEqual([]);
	});

	test("enabled only with strict =1", () => {
		process.env.FUSION_CODE_OUTCOME_CAPTURE = "1";
		expect(isOutcomeCaptureEnabled()).toBe(true);
		process.env.FUSION_CODE_OUTCOME_CAPTURE = "true";
		expect(isOutcomeCaptureEnabled()).toBe(false);
		process.env.FUSION_CODE_OUTCOME_CAPTURE = "0";
		expect(isOutcomeCaptureEnabled()).toBe(false);
	});
});

describe("consent resolution order (issue #442)", () => {
	const {
		resolveOutcomeConsent,
		TENANT_POLICY_FILE,
	} = require("src/services/outcome/outcomeCapture.js");
	const { writeFileSync, unlinkSync, mkdirSync } = require("node:fs");

	function writeTenantPolicy(value: unknown): void {
		mkdirSync(testConfigDir, { recursive: true });
		writeFileSync(
			join(testConfigDir, TENANT_POLICY_FILE),
			typeof value === "string" ? value : JSON.stringify(value),
			"utf-8",
		);
	}

	function removeTenantPolicy(): void {
		try {
			unlinkSync(join(testConfigDir, TENANT_POLICY_FILE));
		} catch {
			// absent
		}
	}

	afterEach(removeTenantPolicy);

	test("table: tenant on + env off = on (tenant)", () => {
		writeTenantPolicy({ outcome_capture: "on" });
		delete process.env.FUSION_CODE_OUTCOME_CAPTURE;
		expect(resolveOutcomeConsent()).toEqual({ enabled: true, source: "tenant" });
	});

	test("table: tenant off + env on = off (tenant wins)", () => {
		writeTenantPolicy({ outcome_capture: "off" });
		process.env.FUSION_CODE_OUTCOME_CAPTURE = "1";
		expect(resolveOutcomeConsent()).toEqual({
			enabled: false,
			source: "tenant",
		});
	});

	test("table: no config + env off = off (default-off)", () => {
		removeTenantPolicy();
		delete process.env.FUSION_CODE_OUTCOME_CAPTURE;
		expect(resolveOutcomeConsent()).toEqual({
			enabled: false,
			source: "default-off",
		});
	});

	test("table: no config + env on = on (env)", () => {
		removeTenantPolicy();
		process.env.FUSION_CODE_OUTCOME_CAPTURE = "1";
		expect(resolveOutcomeConsent()).toEqual({ enabled: true, source: "env" });
	});

	test("malformed config = off (fail-closed)", () => {
		writeTenantPolicy("{not valid json");
		process.env.FUSION_CODE_OUTCOME_CAPTURE = "1";
		expect(resolveOutcomeConsent()).toEqual({
			enabled: false,
			source: "default-off",
		});
	});

	test("unknown value = off (fail-closed)", () => {
		writeTenantPolicy({ outcome_capture: "maybe" });
		process.env.FUSION_CODE_OUTCOME_CAPTURE = "1";
		expect(resolveOutcomeConsent()).toEqual({
			enabled: false,
			source: "default-off",
		});
	});
});

describe("simulated session event classes", () => {
	test("accept → reject → revert → edit_after_accept", async () => {
		process.env.FUSION_CODE_OUTCOME_CAPTURE = "1";
		const file = join(testConfigDir, "sim.ts");

		// accepted
		await recordEditDecision({
			editId: "tu-accept",
			allowed: true,
			latencyFromProposalMs: 120,
			path: file,
			source: "permission",
		});

		// rejected
		await recordEditDecision({
			editId: "tu-reject",
			allowed: false,
			latencyFromProposalMs: 80,
			source: "permission",
		});

		// settle post-accept hash (turn-end snapshot) — file content is the
		// post-edit baseline
		await writeFile(file, "accepted content\n", "utf-8");
		await settleAcceptedEdits([file]);

		// edit-after-accept: file diverges from the settled hash
		await writeFile(file, "user manual edit\n", "utf-8");
		await detectEditAfterAccept(file);

		// revert
		await recordRewind("msg-rewind", [file]);

		const events = await readAllEvents();
		const outcomes = events.map((e) => e.outcome);
		expect(outcomes).toContain("accepted");
		expect(outcomes).toContain("rejected");
		expect(outcomes).toContain("edited_after_accept");
		expect(outcomes).toContain("reverted");

		const accepted = events.find((e) => e.outcome === "accepted");
		expect(accepted?.edit_id).toBe("tu-accept");
		expect(accepted?.latency_from_proposal_ms).toBe(120);
		expect(accepted?.session_id).toBeString();

		const reverted = events.find((e) => e.outcome === "reverted");
		expect(reverted?.edit_id).toBe("msg-rewind");
		expect(reverted?.path).toBe(file);
	});

	test("no divergence → no edited_after_accept event", async () => {
		process.env.FUSION_CODE_OUTCOME_CAPTURE = "1";
		const file = join(testConfigDir, "same.ts");
		await recordEditDecision({
			editId: "tu-a",
			allowed: true,
			path: file,
			source: "permission",
		});
		await settleAcceptedEdits([file]);
		await detectEditAfterAccept(file);
		const events = await readAllEvents();
		expect(events.some((e) => e.outcome === "edited_after_accept")).toBe(false);
	});
});

describe("correlation id passthrough", () => {
	test("setOutcomeCorrelationId attaches latest id to events", async () => {
		process.env.FUSION_CODE_OUTCOME_CAPTURE = "1";
		setOutcomeCorrelationId("gw-corr-123");
		await recordOutcomeEvent("accepted", "tu-c", { source: "permission" });
		const events = await readAllEvents();
		expect(events[0]?.correlation_id).toBe("gw-corr-123");
	});

	test("env override wins for round-trip testing", async () => {
		process.env.FUSION_CODE_OUTCOME_CAPTURE = "1";
		process.env.FUSION_CODE_CORRELATION_ID = "gw-corr-env";
		setOutcomeCorrelationId("gw-corr-header");
		await recordOutcomeEvent("accepted", "tu-d", { source: "permission" });
		const events = await readAllEvents();
		expect(events[0]?.correlation_id).toBe("gw-corr-env");
	});
});

describe("event hygiene", () => {
	test("schema-fixed fields only — no content keys", async () => {
		process.env.FUSION_CODE_OUTCOME_CAPTURE = "1";
		await recordOutcomeEvent("accepted", "tu-e", {
			source: "permission",
			path: "/tmp/f.ts",
		});
		const events = await readAllEvents();
		const allowed = new Set([
			"ts",
			"session_id",
			"edit_id",
			"outcome",
			"latency_from_proposal_ms",
			"correlation_id",
			"source",
			"path",
		]);
		for (const e of events) {
			for (const key of Object.keys(e)) {
				expect(allowed.has(key)).toBe(true);
			}
		}
	});
});

describe("export hook", () => {
	test("export writes combined JSONL to file and stdout", async () => {
		process.env.FUSION_CODE_OUTCOME_CAPTURE = "1";
		await recordOutcomeEvent("accepted", "tu-f", { source: "permission" });
		await recordOutcomeEvent("rejected", "tu-g", { source: "permission" });
		const dest = join(testConfigDir, "export.jsonl");
		const result = await exportOutcomes({ destFile: dest });
		expect(result.count).toBe(2);
		const content = await readFile(dest, "utf-8");
		expect(content.trim().split("\n").length).toBe(2);

		// --since filter excludes everything in the future-dated window
		const none = await exportOutcomes({
			destFile: join(testConfigDir, "none.jsonl"),
			sinceISO: new Date(Date.now() + 3_600_000).toISOString(),
		});
		expect(none.count).toBe(0);
	});
});

describe("gateway correlation round-trip", () => {
	test("postMessages captures x-fusion-correlation-id from LLM response", async () => {
		process.env.FUSION_CODE_OUTCOME_CAPTURE = "1";
		// getUserAgent depends on the build-time MACRO.VERSION — mock at source
		// so the httpClient module loads outside a bundled build.
		const { mock } = await import("bun:test");
		const actualHttp = await import("src/utils/http.js");
		mock.module("src/utils/http.js", () => ({
			...actualHttp,
			getUserAgent: () => "fusion-code/test",
		}));
		const { postMessages } = await import(
			"src/services/llm/httpClient.js"
		);
		const sseBody =
			"event: message_start\ndata: {\"type\":\"message_start\"}\n\n";
		const fetchFn = (async () =>
			new Response(sseBody, {
				status: 200,
				headers: {
					"content-type": "text/event-stream",
					"x-fusion-correlation-id": "gw-corr-rt-42",
				},
			})) as unknown as SdkFetch;
		await postMessages({
			baseUrl: "http://127.0.0.1:1",
			body: "{}",
			fetchFn,
		});
		await recordOutcomeEvent("accepted", "tu-rt", { source: "permission" });
		const events = await readAllEvents();
		expect(events[0]?.correlation_id).toBe("gw-corr-rt-42");
	});
});
