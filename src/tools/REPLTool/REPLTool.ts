import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { z } from "zod/v4";
import { buildTool } from "../../Tool.js";
import { logForDebugging } from "../../utils/debug.js";
import { lazySchema } from "../../utils/lazySchema.js";
import { REPL_TOOL_NAME } from "./constants.js";
import { isReplPersistEnabled, runInKernel } from "./kernel.js";

const MAX_CODE_CHARS = 64_000;
const MAX_OUTPUT_CHARS = 30_000;
const MAX_READ_CHARS = 256_000;
const EXEC_TIMEOUT_MS = 10 * 60 * 1000;

const inputSchema = lazySchema(() =>
	z.strictObject({
		code: z
			.string()
			.max(MAX_CODE_CHARS)
			.describe(
				"JavaScript (async) to execute. Several tool calls in one step. The value of the last expression is returned to the model; keep it small (filter results before returning them).",
			),
	}),
);
type InputSchema = ReturnType<typeof inputSchema>;

const outputSchema = lazySchema(() =>
	z.object({
		result: z.string(),
		toolsUsed: z.array(z.string()),
		durationMs: z.number(),
	}),
);
type OutputSchema = ReturnType<typeof outputSchema>;
export type Output = z.infer<OutputSchema>;

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;

// Shell call: $`cmd` returns a promise (await = stdout string) with
// .text()/.json()/.nothrow() attached, plus exitCode/stderr for inspection.
type ShellResult = Promise<string> & {
	stdout: string;
	stderr: string;
	exitCode: number;
	threw: boolean;
	text(): string;
	json(): unknown;
	nothrow(): ShellResult;
};

function runShell(command: string): ShellResult {
	let resolveFn!: (value: string) => void;
	const shell = new Promise<string>((resolve) => {
		resolveFn = resolve;
	}) as ShellResult;
	shell.stdout = "";
	shell.stderr = "";
	shell.exitCode = 0;
	shell.threw = false;
	shell.text = () => shell.stdout;
	shell.json = () => {
		try {
			return JSON.parse(shell.stdout);
		} catch {
			return null;
		}
	};
	shell.nothrow = () => shell;
	const child = spawn("bash", ["-c", command], {
		cwd: process.cwd(),
	});
	let stdout = "";
	let stderr = "";
	child.stdout?.on("data", (chunk: Buffer) => {
		stdout += chunk.toString();
	});
	child.stderr?.on("data", (chunk: Buffer) => {
		stderr += chunk.toString();
	});
	child.on("error", (err) => {
		shell.threw = true;
		shell.stderr = String(err);
		shell.exitCode = 127;
		resolveFn(stderr);
	});
	child.on("close", (code) => {
		shell.stdout = stdout;
		shell.stderr = stderr;
		shell.exitCode = code ?? 1;
		if (code !== 0) shell.threw = true;
		resolveFn(stdout);
	});
	return shell;
}

function makeBindings(
	toolsUsed: string[],
	logCall: (tool: string, detail: string) => void,
): Record<string, unknown> {
	const shell = (
		strings: TemplateStringsArray | string,
		...values: unknown[]
	) => {
		const command =
			typeof strings === "string"
				? strings
				: strings.reduce((acc, part, i) => {
						const v = values[i - 1];
						// no shell escaping: code is trusted in bench mode, values are
						// interpolated raw so operators like | and > inside variables work
						return acc + String(v) + part;
					});
		toolsUsed.push("Bash");
		logCall("Bash", command);
		return runShell(command);
	};
	return {
		$: shell,
		read: async (filePath: string): Promise<string> => {
			toolsUsed.push("Read");
			logCall("Read", filePath);
			const text = await fs.readFile(filePath, "utf8");
			return text.length > MAX_READ_CHARS
				? text.slice(0, MAX_READ_CHARS)
				: text;
		},
		write: async (filePath: string, content: string): Promise<string> => {
			toolsUsed.push("Write");
			logCall("Write", filePath);
			await fs.mkdir(path.dirname(filePath), { recursive: true });
			await fs.writeFile(filePath, content, "utf8");
			return `wrote ${filePath} (${content.length} chars)`;
		},
		edit: async (
			filePath: string,
			oldText: string,
			newText: string,
		): Promise<string> => {
			toolsUsed.push("Edit");
			logCall("Edit", filePath);
			const text = await fs.readFile(filePath, "utf8");
			if (!text.includes(oldText)) {
				throw new Error(`edit target not found in ${filePath}`);
			}
			const edited = text.replace(oldText, newText);
			await fs.writeFile(filePath, edited, "utf8");
			return `edited ${filePath}`;
		},
		glob: async (pattern: string, dir?: string): Promise<string[]> => {
			toolsUsed.push("Glob");
			logCall("Glob", `${pattern} in ${dir ?? process.cwd()}`);
			const base = dir ?? process.cwd();
			const shell = runShell(
				`find ${JSON.stringify(base)} -name ${JSON.stringify(pattern)} -type f 2>/dev/null | head -200`,
			);
			await shell;
			return shell.stdout.split("\n").filter(Boolean);
		},
		grep: async (pattern: string, dir?: string): Promise<string> => {
			toolsUsed.push("Grep");
			logCall("Grep", `${pattern} in ${dir ?? process.cwd()}`);
			const base = dir ?? process.cwd();
			const shell = runShell(
				`rg -n --max-count 200 ${JSON.stringify(pattern)} ${JSON.stringify(base)} 2>/dev/null || grep -rn ${JSON.stringify(pattern)} ${JSON.stringify(base)} 2>/dev/null | head -200`,
			);
			await shell;
			return shell.stdout;
		},
	};
}

function truncate(text: string): string {
	return text.length > MAX_OUTPUT_CHARS
		? text.slice(0, MAX_OUTPUT_CHARS) +
				`... [truncated ${text.length - MAX_OUTPUT_CHARS} chars]`
		: text;
}

// New Function bodies don't return the last expression's value. Try an
// implicit return of the final line first (covers the common "last line is
// the result object" style); on SyntaxError fall back to the raw body.
function withImplicitReturn(code: string): string {
	const trimmed = code.trimEnd().replace(/;+\s*$/, "");
	const lastBreak = Math.max(
		trimmed.lastIndexOf("\n"),
		trimmed.lastIndexOf(";"),
	);
	const lastLine = trimmed.slice(lastBreak + 1).trim();
	if (lastLine.length === 0) return `"use strict";\n${trimmed}`;
	return `"use strict";\n${trimmed.slice(0, lastBreak + 1)}\nreturn (\n${lastLine}\n);`;
}

async function executeCode(code: string): Promise<{
	result: string;
	toolsUsed: string[];
	durationMs: number;
}> {
	const toolsUsed: string[] = [];
	// Observability (code-mode-design §2.4): inner calls bypass the normal
	// tool pipeline, so record each one here with a truncated detail — this
	// is the only place they are individually visible.
	const logCall = (tool: string, detail: string): void => {
		logForDebugging(
			`repl call: ${tool} ${detail.length > 120 ? `${detail.slice(0, 120)}…` : detail}`,
		);
	};
	const bindings = makeBindings(toolsUsed, logCall);
	const keys = Object.keys(bindings);
	let fn: ReturnType<typeof AsyncFunction>;
	try {
		fn = new AsyncFunction(...keys, withImplicitReturn(code));
	} catch {
		// implicit-return transform produced invalid syntax (multi-line last
		// statement) — run the code verbatim
		fn = new AsyncFunction(...keys, `"use strict";\n${code}`);
	}
	const started = Date.now();
	const timeout = setTimeout(() => {
		logForDebugging(
			`repl: execution exceeded ${EXEC_TIMEOUT_MS}ms, abandoning wait`,
		);
	}, EXEC_TIMEOUT_MS);
	try {
		// Persistent kernel path (code-mode-design §7): flag-gated; the
		// default stays the stateless per-call AsyncFunction above.
		const execution = isReplPersistEnabled()
			? runInKernel(code, bindings)
			: fn(...keys.map((k) => bindings[k]));
		const raw = await Promise.race([
			execution,
			new Promise((_, reject) =>
				setTimeout(
					() =>
						reject(
							new Error(`REPL execution timed out after ${EXEC_TIMEOUT_MS}ms`),
						),
					EXEC_TIMEOUT_MS,
				),
			),
		]);
		const durationMs = Date.now() - started;
		const result =
			raw === undefined || raw === ""
				? "(undefined — return a small value on the last line)"
				: typeof raw === "string"
					? raw
					: JSON.stringify(raw, null, 1);
		const counts = toolsUsed.reduce<Record<string, number>>((acc, t) => {
			acc[t] = (acc[t] ?? 0) + 1;
			return acc;
		}, {});
		logForDebugging(
			`repl: exec ok calls=${toolsUsed.length} tools=${Object.entries(counts).map(([t, n]) => `${t}x${n}`).join(",") || "none"} ${durationMs}ms`,
		);
		return { result: truncate(result), toolsUsed, durationMs };
	} catch (err) {
		const durationMs = Date.now() - started;
		const message = err instanceof Error ? err.message : String(err);
		logForDebugging(`repl: exec failed ${durationMs}ms: ${message}`);
		throw new Error(
			`REPL error (${toolsUsed.join(",") || "no tools"}): ${message}`,
		);
	} finally {
		clearTimeout(timeout);
	}
}

const DESCRIPTION = `Executes a piece of JavaScript that makes several tool calls in one step. Shell commands run via $\`cmd\` (await, then .text()/.json()/.nothrow()), files via read/write/edit, search via glob/grep. Intermediate results stay in the script; only the last expression's value returns. Use for multi-step changes, filtered searches, and parallel commands.`;

export const REPLTool = buildTool({
	name: REPL_TOOL_NAME,
	description: async () => DESCRIPTION,
	get inputSchema(): InputSchema {
		return inputSchema();
	},
	get outputSchema(): OutputSchema {
		return outputSchema();
	},
	maxResultSizeChars: MAX_OUTPUT_CHARS + 1000,
	isConcurrencySafe: () => false,
	isReadOnly: () => false,
	async prompt() {
		return [
			`Run several tool calls from one piece of JavaScript. Available bindings:`,
			`- $\`command\` — shell (bash). await $\`cmd\` returns the stdout string directly. .nothrow() suppresses the non-zero-exit throw (use it before await); .json() parses stdout as JSON; do NOT call .text() — awaiting already gives the text.`,
			`- read(path) → file text; write(path, content); edit(path, oldText, newText).`,
			`- glob(pattern, dir?) → matching paths; grep(pattern, dir?) → matching lines.`,
			`The value of the last expression is what you receive — return only the part you need to read (filter, map, pick fields). Code stops after 10 minutes.${
				isReplPersistEnabled()
					? " Variables persist between REPL calls (top-level plain assignments and var; let/const are call-scoped). __last holds the previous call's returned value."
					: " Variables do not persist between REPL calls."
			}`,
			`Example: const files = await $\`rg -l "retryPolicy" src\`.text(); await edit(files.split("\\n")[0], "maxAttempts: 3", "maxAttempts: 5"); ({ edited: files.split("\\n")[0] })`,
		].join("\n");
	},
	async call(input: z.infer<InputSchema>) {
		const out = await executeCode(input.code);
		return { data: out };
	},
	mapToolResultToToolResultBlockParam(output, toolUseID) {
		const parts = [`Result: ${output.result}`];
		if (output.toolsUsed.length > 0) {
			parts.push(`Tools used: ${output.toolsUsed.join(", ")}`);
		}
		return {
			tool_use_id: toolUseID,
			type: "tool_result" as const,
			content: parts.join("\n"),
		};
	},
});
