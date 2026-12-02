import vm from "node:vm";
import { logForDebugging } from "../../utils/debug.js";

// Cross-call persistent REPL kernel (code-mode-design §7, Scroll
// 2608.21690 convergence): when FUSION_CODE_REPL_PERSIST=1, REPL code
// runs in a per-process vm context whose user variables survive between
// REPL calls. Off by default — the stateless AsyncFunction path in
// REPLTool.ts stays the default until the bench gate shows a measured
// delta. One context per process (bench = one agent per process); wired
// into clearSessionCaches so /clear, --resume and compaction drop it.

const MAX_RETAINED_CHARS = 1_000_000;
// Estimated per-value charge when JSON.stringify cannot produce a size
// (circular structures, functions, big typed arrays).
const UNMEASURABLE_CHARS = 10_000;

type Kernel = { context: vm.Context };

let kernel: Kernel | null = null;

export function isReplPersistEnabled(): boolean {
	return process.env.FUSION_CODE_REPL_PERSIST === "1";
}

export function resetReplKernel(reason: string): void {
	if (kernel !== null) {
		logForDebugging(`repl kernel reset: ${reason}`);
	}
	kernel = null;
}

// Mirrors withImplicitReturn in REPLTool.ts (kept local: importing from
// REPLTool.ts would make kernel.ts part of the REPLTool→Tool.js TDZ loop).
function implicitReturnBody(code: string): string {
	const trimmed = code.trimEnd().replace(/;+\s*$/, "");
	const lastBreak = Math.max(
		trimmed.lastIndexOf("\n"),
		trimmed.lastIndexOf(";"),
	);
	const lastLine = trimmed.slice(lastBreak + 1).trim();
	// No "use strict" here: strict mode forbids implicit globals, but the
	// persistence contract needs top-level assignments to land on the vm
	// global so they survive to the next call.
	if (lastLine.length === 0) return trimmed;
	return `${trimmed.slice(0, lastBreak + 1)}\nreturn (\n${lastLine}\n);`;
}

function wrap(code: string): string {
	return `(async () => {\n${implicitReturnBody(code)}\n})()`;
}

function estimateChars(value: unknown): number {
	if (typeof value === "string") return value.length;
	if (typeof value === "function") return UNMEASURABLE_CHARS;
	try {
		const text = JSON.stringify(value) ?? "";
		return text.length > UNMEASURABLE_CHARS
			? UNMEASURABLE_CHARS
			: Math.max(text.length, 1);
	} catch {
		return UNMEASURABLE_CHARS;
	}
}

function enforceRetainedBudget(context: vm.Context, bindings: string[]): void {
	const reserved = new Set([...bindings, "__last"]);
	const names = Object.getOwnPropertyNames(context).filter(
		(name) => !reserved.has(name),
	);
	let total = 0;
	console.error("DEBUG enforce names=", names, "MAX=", MAX_RETAINED_CHARS);
	const sizes = new Map<string, number>();
	for (const name of names) {
		const size = estimateChars((context as Record<string, unknown>)[name]);
		sizes.set(name, size);
		total += size;
	}
	for (const name of names) {
		if (total <= MAX_RETAINED_CHARS) break;
		logForDebugging(
			`repl kernel: dropped ${name} (${sizes.get(name)} est chars) to stay under ${MAX_RETAINED_CHARS}`,
		);
		// Bun quirk: deleting through the context proxy does not reach the
		// vm's real global object — run the delete inside the vm itself.
		new vm.Script(`delete globalThis[${JSON.stringify(name)}]`).runInContext(
			context,
		);
		total -= sizes.get(name) ?? 0;
	}
}

// Runs `code` in the persistent context. Bindings are refreshed before
// every run (they close over per-call state); user variables persist.
export async function runInKernel(
	code: string,
	bindings: Record<string, unknown>,
): Promise<unknown> {
	if (kernel === null) {
		kernel = { context: vm.createContext({ __last: undefined }) };
		logForDebugging("repl kernel: context created");
	}
	const context = kernel.context;
	for (const [name, value] of Object.entries(bindings)) {
		(context as Record<string, unknown>)[name] = value;
	}
	// Bun parses vm.Script lazily: a bad implicit-return transform surfaces
	// at runInContext, not at construction — the SyntaxError fallback lives
	// around the run, filtered so user runtime errors still propagate.
	const runScript = async (source: string): Promise<unknown> => {
		// Completion value is the IIFE promise; awaiting it propagates both
		// the resolved value and rejections to the caller's error handling.
		return await new vm.Script(source).runInContext(context);
	};
	let raw: unknown;
	try {
		raw = await runScript(wrap(code));
	} catch (error) {
		// vm parse errors come from the vm realm: instanceof SyntaxError
		// fails under Bun, so match on the name
		if ((error as Error)?.name === "SyntaxError") {
			// implicit-return transform produced invalid syntax — run verbatim
			raw = await runScript(`(async () => {\n${code}\n})()`);
		} else {
			throw error;
		}
	}
	(context as Record<string, unknown>)["__last"] =
		raw === undefined ? null : raw;
	enforceRetainedBudget(context, Object.keys(bindings));
	return raw;
}
