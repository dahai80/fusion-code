import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { getSessionId } from "src/bootstrap/state.js";
import { logEvent } from "src/services/analytics/index.js";
import { logForDebugging } from "src/utils/debug.js";
import { getFusionConfigHomeDir } from "src/utils/envUtils.js";
import { execFileNoThrowWithCwd } from "src/utils/execFileNoThrow.js";
import { getInitialSettings } from "src/utils/settings/settings.js";

const DEFAULT_TIMEOUT_SECONDS = 300;
const DEFAULT_MAX_CONSECUTIVE_BLOCKS = 3;
const OUTPUT_TAIL_CHARS = 4000;
const GATE_DIR_NAME = "delivery-gate";
const GATE_FILE_PREFIX = "gate-";

export type DeliveryGateMode = "off" | "tests" | "tests+autotest";

export type DeliveryGateConfig = {
	mode: DeliveryGateMode;
	timeoutSeconds: number;
	maxConsecutiveBlocks: number;
};

export type DetectedTestCommand = {
	command: string;
	source: string;
};

export type DeliveryGateStatus =
	| "passed"
	| "failed"
	| "timeout"
	| "no_test_command";

export type DeliveryGateResult = {
	status: DeliveryGateStatus;
	command: string;
	exitCode: number | null;
	durationMs: number;
	outputTail: string;
};

// Process-wide guard: while the gate is running its own test command, nested
// queries (subagents, hooks) in the same process must not re-enter the gate.
let gateRunning = false;

// Loop protection state: consecutive failed gate runs in this process, and the
// signature of the last blocked result. Reset when the gate passes or is off.
let consecutiveBlocks = 0;
let lastBlockedSignature = "";

export function resetDeliveryGateStateForTest(): void {
	gateRunning = false;
	consecutiveBlocks = 0;
	lastBlockedSignature = "";
	phase2NoticeEmitted = false;
}

function parseMode(value: string | undefined): DeliveryGateMode | null {
	if (value === "off" || value === "tests" || value === "tests+autotest") {
		return value;
	}
	return null;
}

export function resolveDeliveryGateConfig(): DeliveryGateConfig {
	// Env override wins over settings so an agent session can always be
	// silenced without touching config files (issue #543 phase 1 contract).
	const envMode = parseMode(process.env.FUSION_CODE_DELIVERY_GATE);
	const settings = getInitialSettings().deliveryGate;
	const mode =
		envMode ??
		parseMode(settings?.mode as string | undefined) ??
		("tests" as DeliveryGateMode);
	return {
		mode,
		timeoutSeconds: settings?.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS,
		maxConsecutiveBlocks:
			settings?.maxConsecutiveBlocks ?? DEFAULT_MAX_CONSECUTIVE_BLOCKS,
	};
}

function placeholderTestScript(script: unknown): boolean {
	return typeof script === "string" && /no test specified/.test(script);
}

async function detectFromPackageJson(
	projectDir: string,
): Promise<DetectedTestCommand | null> {
	try {
		const raw = await readFile(join(projectDir, "package.json"), "utf-8");
		const pkg = JSON.parse(raw) as { scripts?: Record<string, string> };
		const testScript = pkg.scripts?.test;
		if (!testScript || placeholderTestScript(testScript)) {
			return null;
		}
		let runner = "npm";
		try {
			await readFile(join(projectDir, "bun.lockb"), "utf-8");
			runner = "bun";
		} catch {
			try {
				await readFile(join(projectDir, "bun.lock"), "utf-8");
				runner = "bun";
			} catch {
				try {
					await readFile(join(projectDir, "pnpm-lock.yaml"), "utf-8");
					runner = "pnpm";
				} catch {
					try {
						await readFile(join(projectDir, "yarn.lock"), "utf-8");
						runner = "yarn";
					} catch {
						// keep npm
					}
				}
			}
		}
		if (runner === "bun") {
			return { command: "bun test", source: "package.json (bun)" };
		}
		return { command: `${runner} test --silent`, source: "package.json" };
	} catch {
		return null;
	}
}

async function fileExists(path: string): Promise<boolean> {
	try {
		await readFile(path, "utf-8");
		return true;
	} catch {
		return false;
	}
}

export async function detectTestCommand(
	projectDir: string,
): Promise<DetectedTestCommand | null> {
	const fromPkg = await detectFromPackageJson(projectDir);
	if (fromPkg) return fromPkg;
	if (await fileExists(join(projectDir, "pyproject.toml"))) {
		return { command: "python -m pytest -q", source: "pyproject.toml" };
	}
	if (await fileExists(join(projectDir, "Cargo.toml"))) {
		return { command: "cargo test --quiet", source: "Cargo.toml" };
	}
	if (await fileExists(join(projectDir, "Makefile"))) {
		const makefile = await readFile(join(projectDir, "Makefile"), "utf-8");
		if (/^test\s*:/m.test(makefile)) {
			return { command: "make test", source: "Makefile" };
		}
	}
	return null;
}

function tail(text: string, maxChars: number): string {
	const trimmed = text.trimEnd();
	if (trimmed.length <= maxChars) return trimmed;
	return `…${trimmed.slice(-maxChars)}`;
}

function gateSignature(result: DeliveryGateResult): string {
	// Deliberately excludes durationMs: wall-clock jitter must not defeat the
	// identical-failure dedup between two runs of the same deterministic test.
	return `${result.command}#${result.exitCode}#${result.outputTail.length}`;
}

async function runTestCommand(
	command: string,
	projectDir: string,
	timeoutSeconds: number,
	abortSignal?: AbortSignal,
): Promise<DeliveryGateResult> {
	const startedAt = Date.now();
	const [file, ...args] = command.split(" ");
	const result = await execFileNoThrowWithCwd(file, args, {
		cwd: projectDir,
		timeout: timeoutSeconds * 1000,
		preserveOutputOnError: true,
		abortSignal,
		shell: false,
	});
	const durationMs = Date.now() - startedAt;
	const combined = `${result.stdout}\n${result.stderr}`.trim();
	// execa reports timeouts via the error message ("Command timed out after ...").
	const timedOut = /timed out/i.test(result.error ?? "");
	const status: DeliveryGateStatus = timedOut
		? "timeout"
		: result.code === 0
			? "passed"
			: "failed";
	return {
		status,
		command,
		exitCode: result.code,
		durationMs,
		outputTail: tail(combined, OUTPUT_TAIL_CHARS),
	};
}

function gateRecordFile(ts: Date): string {
	const date = ts.toISOString().slice(0, 10);
	return join(
		getFusionConfigHomeDir(),
		GATE_DIR_NAME,
		`${GATE_FILE_PREFIX}${date}.jsonl`,
	);
}

export async function recordGateResult(
	result: DeliveryGateResult,
	projectDir: string,
	mode: DeliveryGateMode,
): Promise<void> {
	const ts = new Date();
	const event = {
		ts: ts.toISOString(),
		session_id: getSessionId(),
		project: projectDir,
		mode,
		status: result.status,
		command: result.command,
		exit_code: result.exitCode,
		duration_ms: result.durationMs,
	};
	try {
		await mkdir(join(getFusionConfigHomeDir(), GATE_DIR_NAME), {
			recursive: true,
		});
		await appendFile(gateRecordFile(ts), `${JSON.stringify(event)}\n`, "utf-8");
	} catch (error) {
		// Fail-open: the gate record must never break the turn.
		logForDebugging(
			`[delivery-gate] record failed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	logEvent("fusion_delivery_gate_result", {
		status: result.status === "passed",
		timedOut: result.status === "timeout",
		duration: result.durationMs,
	});
}

export function formatGateFeedback(result: DeliveryGateResult): string {
	if (result.status === "timeout") {
		return [
			"Delivery gate: test run timed out.",
			`Command: ${result.command}`,
			`Elapsed: ${(result.durationMs / 1000).toFixed(1)}s (limit reached).`,
			"Investigate why the test command hangs (watchers, missing teardown, interactive prompts) and fix or scope it down.",
		].join("\n");
	}
	return [
		"Delivery gate: automated tests failed after your edits.",
		`Command: ${result.command}`,
		`Exit code: ${result.exitCode}`,
		`Duration: ${(result.durationMs / 1000).toFixed(1)}s`,
		"",
		"Failing output (tail):",
		result.outputTail,
		"",
		"Fix the failures. The gate re-runs the same command automatically after your next edit.",
	].join("\n");
}

// Phase 2 (tests+autotest) routes UI-facing changes through fusion-autotest.
// fusion-autotest currently lacks a headless single-shot CLI for arbitrary
// repos (its CLI is app/flow-oriented), so the autotest leg is pending an
// upstream follow-up. Emit a one-time notice so the mode is not silently
// identical to "tests".
let phase2NoticeEmitted = false;

export function consumePhase2Notice(mode: DeliveryGateMode): string | null {
	if (mode !== "tests+autotest" || phase2NoticeEmitted) {
		return null;
	}
	phase2NoticeEmitted = true;
	return "Delivery gate: mode is tests+autotest but the fusion-autotest leg is pending a headless single-shot CLI upstream; running the tests leg only this session.";
}

export type DeliveryGateDecision =
	| { action: "skip"; reason: string }
	| { action: "run" }
	| { action: "block"; feedback: string; result: DeliveryGateResult };

// Central gate decision used by the stop-hook wiring. Pure control logic:
// config resolution, trigger conditions, loop protection, execution.
export async function maybeRunDeliveryGate(input: {
	projectDir: string;
	editsPendingVerification: boolean;
	abortSignal?: AbortSignal;
}): Promise<DeliveryGateDecision> {
	if (gateRunning) {
		return { action: "skip", reason: "gate already running" };
	}
	const config = resolveDeliveryGateConfig();
	if (config.mode === "off") {
		return { action: "skip", reason: "mode off" };
	}
	if (!input.editsPendingVerification) {
		return { action: "skip", reason: "no edits pending verification" };
	}
	if (consecutiveBlocks >= config.maxConsecutiveBlocks) {
		return {
			action: "skip",
			reason: `consecutive block cap reached (${consecutiveBlocks})`,
		};
	}
	const detected = await detectTestCommand(input.projectDir);
	if (!detected) {
		return { action: "skip", reason: "no test command detected" };
	}
	gateRunning = true;
	try {
		const result = await runTestCommand(
			detected.command,
			input.projectDir,
			config.timeoutSeconds,
			input.abortSignal,
		);
		void recordGateResult(result, input.projectDir, config.mode).catch(
			() => {},
		);
		if (result.status === "passed") {
			consecutiveBlocks = 0;
			lastBlockedSignature = "";
			return { action: "skip", reason: "gate passed" };
		}
		const signature = gateSignature(result);
		if (signature === lastBlockedSignature) {
			// Identical failure with no new signal — do not spin the agent.
			return { action: "skip", reason: "identical failure already reported" };
		}
		consecutiveBlocks += 1;
		lastBlockedSignature = signature;
		return { action: "block", feedback: formatGateFeedback(result), result };
	} finally {
		gateRunning = false;
	}
}
