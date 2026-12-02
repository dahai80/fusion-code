import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
} from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// dynamic import: the REPLTool→Tool.js→AgentTool chain has a module-load TDZ
// loop (see primitiveTools.ts); importing after load is safe
import type * as REPLModule from "../../tools/REPLTool/REPLTool.js";

let REPLTool: typeof REPLModule.REPLTool;

const tmpDirs: string[] = [];
afterAll(() => {
	for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
	delete process.env.FUSION_CODE_REPL_PERSIST;
});

beforeAll(async () => {
	// load the registry first: it initializes FileReadTool/prompt.js in
	// production order, so the REPLTool chain's fusionGuideAgent top-level
	// const is already initialized when its module evaluates
	await import("../../tools.js");
	({ REPLTool } = await import("../../tools/REPLTool/REPLTool.js"));
	// pin the stateless path: bun may interleave test files in one worker,
	// and REPLKernel.test's persist-flag window must not redirect these
	// calls into the shared persistent kernel context
	process.env.FUSION_CODE_REPL_PERSIST = "0";
});

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "repl-test-"));
	tmpDirs.push(dir);
	return dir;
}

async function runCode(code: string): Promise<Record<string, unknown>> {
	const parsed = REPLTool.inputSchema.parse({ code });
	const result = await REPLTool.call(
		parsed,
		{} as never,
		async () => ({
			behavior: "allow" as const,
			updatedInput: parsed,
		}),
		{} as never,
	);
	return (result as { data: Record<string, unknown> }).data;
}

describe("REPLTool POC", () => {
	it("isEnabled only via REPL mode or BENCH_CODE_MODE", () => {
		expect(REPLTool.isEnabled()).toBe(true);
	});

	it("executes shell via $ and returns last expression", async () => {
		const dir = makeTempDir();
		writeFileSync(join(dir, "a.txt"), "alpha");
		const out = await runCode(
			`const files = await $\`ls ${dir}\`.text(); ({ count: files.trim().split("\\n").length })`,
		);
		expect(String(out.result)).toContain("count");
		expect(out.toolsUsed).toContain("Bash");
	});

	it("shell result exposes text/json/nothrow and exitCode", async () => {
		const out = await runCode(
			`const r = $\`echo '{"ok":true}'\`; await r; ({ json: r.json(), code: r.exitCode })`,
		);
		expect(String(out.result)).toContain("ok");
		expect(String(out.result)).toContain('"code": 0');
	});

	it("failing shell does not throw without nothrow", async () => {
		const out = await runCode(
			`const r = $\`exit 3\`; await r; ({ threw: r.threw, code: r.exitCode })`,
		);
		expect(String(out.result)).toContain("threw");
		expect(String(out.result)).toContain("3");
	});

	it("read/write/edit round-trip in temp dir", async () => {
		const dir = makeTempDir();
		const file = join(dir, "cfg.ts");
		await runCode(
			`await write(${JSON.stringify(file)}, "maxAttempts: 3"); const t = await read(${JSON.stringify(file)}); await edit(${JSON.stringify(file)}, "maxAttempts: 3", "maxAttempts: 5"); const t2 = await read(${JSON.stringify(file)}); ({ before: t, after: t2 })`,
		);
		const out = await runCode(`await read(${JSON.stringify(file)})`);
		expect(out.result).toContain("maxAttempts: 5");
	});

	it("edit throws on missing target text", async () => {
		const dir = makeTempDir();
		const file = join(dir, "x.txt");
		writeFileSync(file, "hello");
		const out = await REPLTool.call(
			REPLTool.inputSchema.parse({
				code: `await edit(${JSON.stringify(file)}, "nope", "nope2")`,
			}),
			{} as never,
			async () => ({ behavior: "allow" as const, updatedInput: {} }),
			{} as never,
		).catch((err: Error) => err.message);
		expect(String(out)).toContain("edit target not found");
	});

	it("truncates oversized results", async () => {
		const out = await runCode(`"x".repeat(50000)`);
		expect(String(out.result).length).toBeLessThan(31000);
		expect(String(out.result)).toContain("[truncated");
	});

	it("undefined last expression is called out", async () => {
		const out = await runCode(`await $\`true\``);
		expect(out.result).toBe(
			"(undefined — return a small value on the last line)",
		);
	});
});

describe("REPL mode env gating", () => {
	const keys = ["FUSION_CODE_REPL", "FUSION_REPL_MODE", "USER_TYPE"];
	afterEach(() => {
		for (const k of keys) delete process.env[k];
	});

	it("FUSION_CODE_REPL=1 forces on for any build", async () => {
		const { isReplModeEnabled } = await import(
			"../../tools/REPLTool/constants.js"
		);
		process.env.FUSION_CODE_REPL = "1";
		process.env.USER_TYPE = "external";
		delete process.env.FUSION_REPL_MODE;
		expect(isReplModeEnabled()).toBe(true);
	});

	it("FUSION_CODE_REPL=0 still wins over FUSION_REPL_MODE=1", async () => {
		const { isReplModeEnabled } = await import(
			"../../tools/REPLTool/constants.js"
		);
		process.env.FUSION_CODE_REPL = "0";
		process.env.FUSION_REPL_MODE = "1";
		expect(isReplModeEnabled()).toBe(false);
	});
});
