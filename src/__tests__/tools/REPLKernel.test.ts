import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type * as KernelModule from "../../tools/REPLTool/kernel.js";

let mod: typeof KernelModule;

beforeEach(async () => {
	mod = await import("../../tools/REPLTool/kernel.js");
	process.env.FUSION_CODE_REPL_PERSIST = "1";
});

afterEach(() => {
	mod.resetReplKernel("test");
	delete process.env.FUSION_CODE_REPL_PERSIST;
});

async function run(code: string, bindings: Record<string, unknown> = {}) {
	return mod.runInKernel(code, bindings);
}

describe("REPL persistent kernel", () => {
	it("flag off by default", () => {
		delete process.env.FUSION_CODE_REPL_PERSIST;
		expect(mod.isReplPersistEnabled()).toBe(false);
	});

	it("variables persist across runs via plain assignment", async () => {
		await run(`counter = 41`);
		const out = await run(`counter + 1`);
		expect(out).toBe(42);
	});

	it("implicit globals persist; declared vars are call-scoped", async () => {
		// code runs inside an async IIFE: var/let/const are function-scoped,
		// only implicit (sloppy-mode) assignments land on the vm global
		await run(`var a = 1; let b = 2; const c = 3; d = 4;`);
		expect(await run(`typeof a`)).toBe("undefined");
		expect(await run(`typeof b`)).toBe("undefined");
		expect(await run(`typeof c`)).toBe("undefined");
		expect(await run(`d`)).toBe(4);
	});

	it("__last holds the previous returned value", async () => {
		await run(`({ n: 7 })`);
		expect(await run(`__last.n`)).toBe(7);
	});

	it("bindings are refreshed per run but not persisted as user vars", async () => {
		await run(`await read(x)`, {
			read: async (p: string) => `content of ${p}`,
			x: "f1",
		});
		// binding usable again on the next run with fresh closure
		const out = await run(`await read(x)`, {
			read: async (p: string) => `content of ${p}`,
			x: "f2",
		});
		expect(out).toBe("content of f2");
	});

	it("rejection propagates from the kernel script", async () => {
		await expect(run(`throw new Error("boom")`)).rejects.toThrow("boom");
	});

	it("implicit return works inside the kernel", async () => {
		const out = await run(`const v = { ok: true }; v`);
		expect(out).toEqual({ ok: true });
	});

	it("verbatim fallback runs code the transform cannot wrap", async () => {
		const out = await run(`for (let i = 0; i < 3; i++) { }\n"done"`);
		expect(out).toBe("done");
	});

	it("size guard drops oldest user variables over budget", async () => {
		// default budget 1MB; a 1M string alone fits, but keep + big exceeds
		await run(`keep = "small"`);
		await run(`big = "x".repeat(1_000_000)`);
		expect(await run(`typeof keep`)).toBe("undefined");
		expect(await run(`typeof big`)).toBe("string");
	});

	it("resetReplKernel drops all state", async () => {
		await run(`stateful = 5`);
		mod.resetReplKernel("test");
		expect(await run(`typeof stateful`)).toBe("undefined");
	});
});
