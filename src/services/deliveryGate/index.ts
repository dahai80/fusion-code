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
	phase2Notice = null;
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
	_projectDir: string,
	_timeoutSeconds: number,
	opts: GateExecOptions,
	execRunner: GateExecRunner,
): Promise<DeliveryGateResult> {
	const startedAt = Date.now();
	const [file, ...args] = command.split(" ");
	const result = await execRunner(file, args, opts);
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

export type DeliveryGateDecision =
	| { action: "skip"; reason: string }
	| { action: "run" }
	| { action: "block"; feedback: string; result: DeliveryGateResult };

// Injectable process runner (issue #543 phase 2). Defaults to the real
// execFileNoThrowWithCwd; tests inject a stub to avoid spawning the host
// repo's toolchain from inside the suite.
export type GateExecOptions = {
	cwd: string;
	timeoutMs: number;
	abortSignal?: AbortSignal;
};

export type GateExecRunner = (
	file: string,
	args: string[],
	opts: GateExecOptions,
) => Promise<{ stdout: string; stderr: string; code: number; error?: string }>;

const defaultExecRunner: GateExecRunner = (file, args, opts) =>
	execFileNoThrowWithCwd(file, args, {
		cwd: opts.cwd,
		timeout: opts.timeoutMs,
		preserveOutputOnError: true,
		abortSignal: opts.abortSignal,
		shell: false,
	});

// Mirrors fusion-autotest verify_cmd.py _is_ui_path (dahai80/fusion-autotest#63,
// landed in #66) so both sides agree on what counts as a UI-facing change.
const UI_FILE_EXTENSIONS = [
	".tsx",
	".jsx",
	".vue",
	".svelte",
	".css",
	".scss",
	".html",
	".swift",
];
const UI_DIRECTORY_MARKERS = [
	"ui/",
	"web/",
	"frontend/",
	"app/",
	"views/",
	"pages/",
	"components/",
];

export function isUiFacingPath(path: string): boolean {
	const lower = path.toLowerCase();
	return (
		UI_FILE_EXTENSIONS.some((ext) => lower.endsWith(ext)) ||
		UI_DIRECTORY_MARKERS.some((dir) => lower.includes(dir))
	);
}

export type AutotestLegStatus =
	| "passed"
	| "failed"
	| "error"
	| "timeout"
	| "cli_missing";

export type AutotestLegResult = {
	status: AutotestLegStatus;
	exitCode: number | null;
	command: string;
	durationMs: number;
	outputTail: string;
	failingChecks: string[];
	evidencePaths: string[];
};

const AUTOTEST_CLI = "fusion-autotest";

function parseAutotestReport(stdout: string): {
	failingChecks: string[];
	evidencePaths: string[];
} {
	try {
		const report = JSON.parse(stdout) as {
			checks?: Array<{ name?: string; status?: string; detail?: string }>;
			screenshots?: string[];
		};
		const failingChecks = (report.checks ?? [])
			.filter((c) => c.status === "fail" || c.status === "error")
			.map((c) => `${c.name ?? "check"}: ${c.status} — ${c.detail ?? "no detail"}`);
		const evidencePaths = Array.isArray(report.screenshots)
			? report.screenshots
			: [];
		return { failingChecks, evidencePaths };
	} catch {
		return { failingChecks: [], evidencePaths: [] };
	}
}

export async function runAutotestLeg(
	projectDir: string,
	changedFiles: string[],
	timeoutSeconds: number,
	execRunner: GateExecRunner,
): Promise<AutotestLegResult> {
	const startedAt = Date.now();
	const command = [
		AUTOTEST_CLI,
		"verify",
		projectDir,
		"--paths",
		changedFiles.join(","),
		"--mode",
		"auto",
		"--timeout",
		String(timeoutSeconds),
	].join(" ");
	const result = await execRunner(
		AUTOTEST_CLI,
		[
			"verify",
			projectDir,
			"--paths",
			changedFiles.join(","),
			"--mode",
			"auto",
			"--timeout",
			String(timeoutSeconds),
		],
		{ cwd: projectDir, timeoutMs: (timeoutSeconds + 30) * 1000 },
	);
	const durationMs = Date.now() - startedAt;
	const combined = `${result.stdout}\n${result.stderr}`.trim();
	const report = parseAutotestReport(result.stdout);
	// execa surfaces a missing binary as a spawn failure, not an exit code.
	const cliMissing =
		/command not found/i.test(result.error ?? "") ||
		/ENOENT/i.test(result.error ?? "");
	const status: AutotestLegStatus = cliMissing
		? "cli_missing"
		: /timed out/i.test(result.error ?? "")
			? "timeout"
			: result.code === 0
				? "passed"
				: report.failingChecks.length > 0
					? "failed"
					: "error";
	return {
		status,
		exitCode: result.code,
		command,
		durationMs,
		outputTail: tail(combined, OUTPUT_TAIL_CHARS),
		failingChecks: report.failingChecks,
		evidencePaths: report.evidencePaths,
	};
}

export function formatAutotestFeedback(result: AutotestLegResult): string {
	if (result.status === "timeout") {
		return [
			"Delivery gate: UI functional verification (fusion-autotest) timed out.",
			`Command: ${result.command}`,
			`Elapsed: ${(result.durationMs / 1000).toFixed(1)}s (limit reached).`,
		].join("\n");
	}
	const lines = [
		"Delivery gate: UI functional verification failed after your edits.",
		`Command: ${result.command}`,
		`Exit code: ${result.exitCode}`,
	];
	if (result.failingChecks.length > 0) {
		lines.push("", "Failing checks:");
		for (const check of result.failingChecks) {
			lines.push(`- ${check}`);
		}
	}
	if (result.evidencePaths.length > 0) {
		lines.push("", "Evidence (screenshots):");
		for (const evidence of result.evidencePaths) {
			lines.push(`- ${evidence}`);
		}
	}
	if (result.failingChecks.length === 0 && result.outputTail.length > 0) {
		lines.push("", "Output (tail):", result.outputTail);
	}
	lines.push(
		"",
		"Fix the UI failures. The gate re-runs verification after your next edit.",
	);
	return lines.join("\n");
}

// Paths passed to fusion-autotest must be relative to the repo root; files
// outside the project dir are not verifiable and are dropped.
function relativeToProject(
	projectDir: string,
	changedFiles: string[],
): string[] {
	const projectPrefix = projectDir.endsWith("/")
		? projectDir
		: `${projectDir}/`;
	const relative: string[] = [];
	for (const file of changedFiles) {
		if (file.startsWith(projectPrefix)) {
			relative.push(file.slice(projectPrefix.length));
		} else if (!file.startsWith("/")) {
			relative.push(file);
		}
	}
	return relative;
}

// One-time notice when mode is tests+autotest but the leg cannot run (CLI
// missing from PATH). Emitted by the stop-hook wiring via consumePhase2Notice
// so the mode is never silently identical to "tests".
let phase2Notice: string | null = null;

export function consumePhase2Notice(mode: DeliveryGateMode): string | null {
	if (mode !== "tests+autotest" || !phase2Notice) {
		return null;
	}
	const notice = phase2Notice;
	phase2Notice = null;
	return notice;
}

// Central gate decision used by the stop-hook wiring. Pure control logic:
// config resolution, trigger conditions, loop protection, execution.
export async function maybeRunDeliveryGate(input: {
	projectDir: string;
	editsPendingVerification: boolean;
	changedFiles?: string[];
	abortSignal?: AbortSignal;
	execRunner?: GateExecRunner;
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
	const execRunner: GateExecRunner = input.execRunner ?? defaultExecRunner;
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
			{
				cwd: input.projectDir,
				timeoutMs: config.timeoutSeconds * 1000,
				abortSignal: input.abortSignal,
			},
			execRunner,
		);
		void recordGateResult(result, input.projectDir, config.mode).catch(
			() => {},
		);
		if (result.status !== "passed") {
			const signature = gateSignature(result);
			if (signature === lastBlockedSignature) {
				// Identical failure with no new signal — do not spin the agent.
				return { action: "skip", reason: "identical failure already reported" };
			}
			consecutiveBlocks += 1;
			lastBlockedSignature = signature;
			return { action: "block", feedback: formatGateFeedback(result), result };
		}
		consecutiveBlocks = 0;
		lastBlockedSignature = "";
		// Phase 2 autotest leg (#543): UI-facing changes route through the
		// fusion-autotest headless verify CLI once the tests leg is green.
		if (config.mode === "tests+autotest") {
			const uiFiles = relativeToProject(input.projectDir, input.changedFiles ?? [])
				.filter(isUiFacingPath);
			if (uiFiles.length > 0) {
				const leg = await runAutotestLeg(
					input.projectDir,
					uiFiles,
					config.timeoutSeconds,
					execRunner,
				);
				if (leg.status === "passed") {
					return { action: "skip", reason: "gate passed (tests + autotest)" };
				}
				if (leg.status === "cli_missing") {
					phase2Notice =
						"Delivery gate: mode is tests+autotest but the fusion-autotest CLI was not found on PATH; the UI verification leg was skipped this session.";
					return { action: "skip", reason: "autotest CLI missing" };
				}
				const signature = `autotest#${gateSignature({
					status: leg.status === "timeout" ? "timeout" : "failed",
					command: leg.command,
					exitCode: leg.exitCode,
					durationMs: leg.durationMs,
					outputTail: leg.failingChecks.join("\n") || leg.outputTail,
				})}`;
				if (signature === lastBlockedSignature) {
					return { action: "skip", reason: "identical failure already reported" };
				}
				consecutiveBlocks += 1;
				lastBlockedSignature = signature;
				return {
					action: "block",
					feedback: formatAutotestFeedback(leg),
					result: {
						status: leg.status === "timeout" ? "timeout" : "failed",
						command: leg.command,
						exitCode: leg.exitCode,
						durationMs: leg.durationMs,
						outputTail: leg.outputTail,
					},
				};
			}
		}
		return { action: "skip", reason: "gate passed" };
	} finally {
		gateRunning = false;
	}
}
