import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type ExecResult = { stdout: string; stderr: string; code: number; error?: string };

function assistantToolUse(name: string, input: Record<string, unknown> = {}) {
	return {
		type: "assistant" as const,
		message: { content: [{ type: "tool_use" as const, name, input }] },
	};
}

describe("editedFilesAfterLastTest", () => {
	test("collects file paths from edits after the last test command", async () => {
		const { editedFilesAfterLastTest } = await import(
			"../../../utils/queryHelpers.js"
		);
		const messages = [
			assistantToolUse("Edit", { file_path: "/repo/src/a.ts" }),
			assistantToolUse("Bash", { command: "bun test" }),
			assistantToolUse("Write", { file_path: "/repo/web/ui.tsx" }),
			assistantToolUse("MultiEdit", { file_path: "/repo/web/b.css" }),
		];
		expect(editedFilesAfterLastTest(messages)).toEqual([
			"/repo/web/ui.tsx",
			"/repo/web/b.css",
		]);
	});

	test("returns empty when no edits at all", async () => {
		const { editedFilesAfterLastTest } = await import(
			"../../../utils/queryHelpers.js"
		);
		expect(editedFilesAfterLastTest([assistantToolUse("Read", {})])).toEqual(
			[],
		);
	});

	test("ignores non-string file_path inputs", async () => {
		const { editedFilesAfterLastTest } = await import(
			"../../../utils/queryHelpers.js"
		);
		expect(
			editedFilesAfterLastTest([assistantToolUse("Edit", { file_path: 42 })]),
		).toEqual([]);
	});
});

describe("isUiFacingPath", () => {
	test("UI extensions and directories are UI-facing", async () => {
		const { isUiFacingPath } = await import(
			"../../../services/deliveryGate/index.js"
		);
		expect(isUiFacingPath("src/components/Button.tsx")).toBe(true);
		expect(isUiFacingPath("web/style.css")).toBe(true);
		expect(isUiFacingPath("frontend/app.html")).toBe(true);
		expect(isUiFacingPath("views/page.vue")).toBe(true);
	});

	test("non-UI paths are not UI-facing", async () => {
		const { isUiFacingPath } = await import(
			"../../../services/deliveryGate/index.js"
		);
		expect(isUiFacingPath("src/utils/index.ts")).toBe(false);
		expect(isUiFacingPath("pyproject.toml")).toBe(false);
		expect(isUiFacingPath("src/service.py")).toBe(false);
	});
});

describe("delivery gate phase 2 autotest leg", () => {
	let projectDir: string;
	let prevGateEnv: string | undefined;
	let maybeRunDeliveryGate: typeof import("../../../services/deliveryGate/index.js").maybeRunDeliveryGate;
	let consumePhase2Notice: typeof import("../../../services/deliveryGate/index.js").consumePhase2Notice;
	let resetState: () => void;
	let execCalls: Array<{ file: string; args: string[] }>;
	let execImpl: (file: string, args: string[]) => ExecResult;

	beforeEach(async () => {
		prevGateEnv = process.env.FUSION_CODE_DELIVERY_GATE;
		process.env.FUSION_CODE_DELIVERY_GATE = "tests+autotest";
		projectDir = mkdtempSync(join(tmpdir(), "f543-"));
		writeFileSync(
			join(projectDir, "package.json"),
			JSON.stringify({ scripts: { test: "echo ok" } }),
		);
		const gate = await import("../../../services/deliveryGate/index.js");
		maybeRunDeliveryGate = gate.maybeRunDeliveryGate;
		consumePhase2Notice = gate.consumePhase2Notice;
		resetState = gate.resetDeliveryGateStateForTest;
		resetState();
		execCalls = [];
		execImpl = () => ({ stdout: "ok", stderr: "", code: 0 });
	});

	afterEach(() => {
		if (prevGateEnv === undefined) {
			delete process.env.FUSION_CODE_DELIVERY_GATE;
		} else {
			process.env.FUSION_CODE_DELIVERY_GATE = prevGateEnv;
		}
		rmSync(projectDir, { recursive: true, force: true });
	});

	const run = (changedFiles: string[]) =>
		maybeRunDeliveryGate({
			projectDir,
			editsPendingVerification: true,
			changedFiles,
			execRunner: async (file, args) => {
				execCalls.push({ file, args });
				return execImpl(file, args);
			},
		});

	test("runs the autotest leg when UI-facing files changed and tests pass", async () => {
		const decision = await run([join(projectDir, "web/App.tsx")]);
		expect(decision.action).toBe("skip");
		const verify = execCalls.find((c) => c.file === "fusion-autotest");
		expect(verify).toBeDefined();
		expect(verify?.args[0]).toBe("verify");
		expect(verify?.args.join(" ")).toContain("--paths");
		expect(verify?.args.join(" ")).toContain("web/App.tsx");
	});

	test("does not run the autotest leg when no UI-facing files changed", async () => {
		const decision = await run([join(projectDir, "src/util.ts")]);
		expect(decision.action).toBe("skip");
		expect(execCalls.find((c) => c.file === "fusion-autotest")).toBeUndefined();
	});

	test("blocks the turn when the autotest leg fails", async () => {
		execImpl = (file) =>
			file === "fusion-autotest"
				? {
						stdout: JSON.stringify({
							status: "fail",
							checks: [
								{ name: "ui-smoke", status: "fail", detail: "click .submit failed" },
							],
							screenshots: ["/tmp/evidence.png"],
						}),
						stderr: "",
						code: 1,
					}
				: { stdout: "ok", stderr: "", code: 0 };
		const decision = await run([join(projectDir, "web/App.tsx")]);
		expect(decision.action).toBe("block");
		if (decision.action === "block") {
			expect(decision.feedback).toContain("fusion-autotest");
			expect(decision.feedback).toContain("ui-smoke");
			expect(decision.feedback).toContain("/tmp/evidence.png");
		}
	});

	test("skips the autotest leg with a visible notice when the CLI is missing", async () => {
		execImpl = (file) =>
			file === "fusion-autotest"
				? { stdout: "", stderr: "", code: 127, error: "command not found: fusion-autotest" }
				: { stdout: "ok", stderr: "", code: 0 };
		const decision = await run([join(projectDir, "web/App.tsx")]);
		expect(decision.action).toBe("skip");
		// Fail-visible: the skipped leg surfaces a one-time notice.
		const notice = consumePhase2Notice("tests+autotest");
		expect(notice).toContain("not found on PATH");
		expect(consumePhase2Notice("tests+autotest")).toBeNull();
	});

	test("mode 'tests' never invokes the autotest leg", async () => {
		process.env.FUSION_CODE_DELIVERY_GATE = "tests";
		const decision = await run([join(projectDir, "web/App.tsx")]);
		expect(decision.action).toBe("skip");
		expect(execCalls.find((c) => c.file === "fusion-autotest")).toBeUndefined();
	});
});
