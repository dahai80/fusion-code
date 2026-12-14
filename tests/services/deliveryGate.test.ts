import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	detectTestCommand,
	formatGateFeedback,
	maybeRunDeliveryGate,
	resetDeliveryGateStateForTest,
	resolveDeliveryGateConfig,
} from "src/services/deliveryGate/index.js";

let tmpRoot: string;
let savedEnv: Record<string, string | undefined>;

beforeEach(async () => {
	tmpRoot = await mkdtemp(join(tmpdir(), "delivery-gate-"));
	await mkdir(join(tmpRoot, "config"), { recursive: true });
	savedEnv = {
		FUSION_CODE_DELIVERY_GATE: process.env.FUSION_CODE_DELIVERY_GATE,
		FUSION_CODE_CONFIG_DIR: process.env.FUSION_CODE_CONFIG_DIR,
	};
	process.env.FUSION_CODE_CONFIG_DIR = join(tmpRoot, "config");
	resetDeliveryGateStateForTest();
});

afterEach(async () => {
	for (const [key, value] of Object.entries(savedEnv)) {
		if (value === undefined) {
			delete process.env[key];
		} else {
			process.env[key] = value;
		}
	}
	await rm(tmpRoot, { recursive: true, force: true });
	resetDeliveryGateStateForTest();
});

describe("detectTestCommand", () => {
	test("package.json with npm test script", async () => {
		await writeFile(
			join(tmpRoot, "package.json"),
			JSON.stringify({ scripts: { test: "jest" } }),
		);
		const detected = await detectTestCommand(tmpRoot);
		expect(detected?.command).toBe("npm test --silent");
		expect(detected?.source).toBe("package.json");
	});

	test("package.json with bun.lock prefers bun test", async () => {
		await writeFile(
			join(tmpRoot, "package.json"),
			JSON.stringify({ scripts: { test: "jest" } }),
		);
		await writeFile(join(tmpRoot, "bun.lock"), "{}");
		const detected = await detectTestCommand(tmpRoot);
		expect(detected?.command).toBe("bun test");
	});

	test("package.json placeholder test script yields null", async () => {
		await writeFile(
			join(tmpRoot, "package.json"),
			JSON.stringify({
				scripts: { test: 'echo "Error: no test specified" && exit 0' },
			}),
		);
		const detected = await detectTestCommand(tmpRoot);
		expect(detected).toBeNull();
	});

	test("pyproject.toml maps to pytest", async () => {
		await writeFile(join(tmpRoot, "pyproject.toml"), "[project]\n");
		const detected = await detectTestCommand(tmpRoot);
		expect(detected?.command).toBe("python -m pytest -q");
	});

	test("Cargo.toml maps to cargo test", async () => {
		await writeFile(join(tmpRoot, "Cargo.toml"), "[package]\n");
		const detected = await detectTestCommand(tmpRoot);
		expect(detected?.command).toBe("cargo test --quiet");
	});

	test("Makefile with test target maps to make test", async () => {
		await writeFile(join(tmpRoot, "Makefile"), "test:\n\techo ok\n");
		const detected = await detectTestCommand(tmpRoot);
		expect(detected?.command).toBe("make test");
	});

	test("empty directory yields null", async () => {
		expect(await detectTestCommand(tmpRoot)).toBeNull();
	});
});

describe("resolveDeliveryGateConfig", () => {
	test("defaults to tests mode", () => {
		delete process.env.FUSION_CODE_DELIVERY_GATE;
		const config = resolveDeliveryGateConfig();
		expect(config.mode).toBe("tests");
		expect(config.timeoutSeconds).toBe(300);
		expect(config.maxConsecutiveBlocks).toBe(3);
	});

	test("env override wins", () => {
		process.env.FUSION_CODE_DELIVERY_GATE = "off";
		expect(resolveDeliveryGateConfig().mode).toBe("off");
		process.env.FUSION_CODE_DELIVERY_GATE = "tests+autotest";
		expect(resolveDeliveryGateConfig().mode).toBe("tests+autotest");
	});

	test("invalid env value falls back to default", () => {
		process.env.FUSION_CODE_DELIVERY_GATE = "nonsense";
		expect(resolveDeliveryGateConfig().mode).toBe("tests");
	});
});

describe("maybeRunDeliveryGate", () => {
	test("skips when mode is off", async () => {
		process.env.FUSION_CODE_DELIVERY_GATE = "off";
		const decision = await maybeRunDeliveryGate({
			projectDir: tmpRoot,
			editsPendingVerification: true,
		});
		expect(decision.action).toBe("skip");
	});

	test("skips when no edits pending verification", async () => {
		delete process.env.FUSION_CODE_DELIVERY_GATE;
		const decision = await maybeRunDeliveryGate({
			projectDir: tmpRoot,
			editsPendingVerification: false,
		});
		expect(decision.action).toBe("skip");
	});

	test("skips when no test command detected", async () => {
		delete process.env.FUSION_CODE_DELIVERY_GATE;
		const decision = await maybeRunDeliveryGate({
			projectDir: tmpRoot,
			editsPendingVerification: true,
		});
		expect(decision.action).toBe("skip");
		if (decision.action === "skip") {
			expect(decision.reason).toBe("no test command detected");
		}
	});

	test("blocks with structured feedback on failing tests", async () => {
		delete process.env.FUSION_CODE_DELIVERY_GATE;
		// Makefile-based detection: make spawns instantly, npm cold start
		// (~3s) blows the 5s per-test timeout.
		await writeFile(join(tmpRoot, "Makefile"), "test:\n\texit 2\n");
		const decision = await maybeRunDeliveryGate({
			projectDir: tmpRoot,
			editsPendingVerification: true,
		});
		expect(decision.action).toBe("block");
		if (decision.action === "block") {
			expect(decision.feedback).toContain("Exit code: 2");
			expect(decision.feedback).toContain("make test");
			expect(decision.result.status).toBe("failed");
		}
	});

	test("skips on identical repeated failure", async () => {
		delete process.env.FUSION_CODE_DELIVERY_GATE;
		await writeFile(join(tmpRoot, "Makefile"), "test:\n\texit 3\n");
		const first = await maybeRunDeliveryGate({
			projectDir: tmpRoot,
			editsPendingVerification: true,
		});
		expect(first.action).toBe("block");
		const second = await maybeRunDeliveryGate({
			projectDir: tmpRoot,
			editsPendingVerification: true,
		});
		expect(second.action).toBe("skip");
		if (second.action === "skip") {
			expect(second.reason).toBe("identical failure already reported");
		}
	});

	test("skips after consecutive block cap", async () => {
		delete process.env.FUSION_CODE_DELIVERY_GATE;
		// Three distinct failures. make always exits 2 for a failing recipe, so
		// distinct signatures come from different-length output (the signature
		// is command#exitCode#outputTail.length).
		const messages = ["fail-A", "fail-BB", "fail-CCC"];
		for (const message of messages) {
			await writeFile(
				join(tmpRoot, "Makefile"),
				`test:\n\t@echo ${message}\n\texit 1\n`,
			);
			const decision = await maybeRunDeliveryGate({
				projectDir: tmpRoot,
				editsPendingVerification: true,
			});
			expect(decision.action).toBe("block");
		}
		await writeFile(
			join(tmpRoot, "Makefile"),
			"test:\n\t@echo fail-DDDD\n\texit 1\n",
		);
		const capped = await maybeRunDeliveryGate({
			projectDir: tmpRoot,
			editsPendingVerification: true,
		});
		expect(capped.action).toBe("skip");
		if (capped.action === "skip") {
			expect(capped.reason).toContain("consecutive block cap reached");
		}
	});

	test("passes cleanly when tests succeed", async () => {
		delete process.env.FUSION_CODE_DELIVERY_GATE;
		await writeFile(join(tmpRoot, "Makefile"), "test:\n\texit 0\n");
		const decision = await maybeRunDeliveryGate({
			projectDir: tmpRoot,
			editsPendingVerification: true,
		});
		expect(decision.action).toBe("skip");
		if (decision.action === "skip") {
			expect(decision.reason).toBe("gate passed");
		}
	});

	test("blocking then passing resets the block counter", async () => {
		delete process.env.FUSION_CODE_DELIVERY_GATE;
		const makefile = join(tmpRoot, "Makefile");
		await writeFile(makefile, "test:\n\texit 1\n");
		const blocked = await maybeRunDeliveryGate({
			projectDir: tmpRoot,
			editsPendingVerification: true,
		});
		expect(blocked.action).toBe("block");
		await writeFile(makefile, "test:\n\texit 0\n");
		const passed = await maybeRunDeliveryGate({
			projectDir: tmpRoot,
			editsPendingVerification: true,
		});
		expect(passed.action).toBe("skip");
	});
});

describe("formatGateFeedback", () => {
	test("timeout feedback names the command and limit", () => {
		const feedback = formatGateFeedback({
			status: "timeout",
			command: "npm test --silent",
			exitCode: null,
			durationMs: 300_000,
			outputTail: "",
		});
		expect(feedback).toContain("timed out");
		expect(feedback).toContain("npm test --silent");
	});

	test("failure feedback includes output tail", () => {
		const feedback = formatGateFeedback({
			status: "failed",
			command: "bun test",
			exitCode: 1,
			durationMs: 1200,
			outputTail: "2 fail, 10 pass",
		});
		expect(feedback).toContain("2 fail, 10 pass");
		expect(feedback).toContain("Exit code: 1");
	});
});
