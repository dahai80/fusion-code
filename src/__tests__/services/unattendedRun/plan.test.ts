import { describe, expect, test } from "bun:test";
import { planExecutionOrder, validatePlan } from "src/services/unattendedRun/plan.js";

function node(overrides: Partial<Parameters<typeof validatePlan>[0]["nodes"][number]> = {}) {
	return {
		id: "node-1",
		title: "do a thing",
		scopeGlobs: ["src/**"],
		dependsOn: [],
		acceptanceCommands: ["bun test"],
		...overrides,
	};
}

describe("validatePlan", () => {
	test("accepts a well-formed plan", () => {
		const plan = {
			nodes: [
				node(),
				node({ id: "node-2", dependsOn: ["node-1"] }),
			],
		};
		expect(validatePlan(plan)).toEqual({ ok: true });
	});

	test("rejects empty plan", () => {
		const result = validatePlan({ nodes: [] });
		expect(result.ok).toBe(false);
	});

	test("rejects unknown dependency", () => {
		const result = validatePlan({ nodes: [node({ dependsOn: ["ghost"] })] });
		expect(result.ok).toBe(false);
		const errors = "errors" in result ? result.errors : [];
		expect(errors[0]).toContain("ghost");
	});

	test("rejects node without scope globs", () => {
		const result = validatePlan({ nodes: [node({ scopeGlobs: [] })] });
		expect(result.ok).toBe(false);
		const errors = "errors" in result ? result.errors : [];
		expect(errors.join(" ")).toContain("scope glob");
	});

	test("rejects node without acceptance commands", () => {
		const result = validatePlan({ nodes: [node({ acceptanceCommands: [] })] });
		expect(result.ok).toBe(false);
		const errors = "errors" in result ? result.errors : [];
		expect(errors.join(" ")).toContain("acceptance");
	});

	test("rejects duplicate node ids", () => {
		const result = validatePlan({ nodes: [node(), node()] });
		expect(result.ok).toBe(false);
		const errors = "errors" in result ? result.errors : [];
		expect(errors.join(" ")).toContain("duplicate");
	});

	test("rejects self-dependency", () => {
		const result = validatePlan({ nodes: [node({ dependsOn: ["node-1"] })] });
		expect(result.ok).toBe(false);
		const errors = "errors" in result ? result.errors : [];
		expect(errors.join(" ")).toContain("itself");
	});

	test("rejects two-node cycle", () => {
		const plan = {
			nodes: [
				node({ id: "a", dependsOn: ["b"] }),
				node({ id: "b", dependsOn: ["a"] }),
			],
		};
		const result = validatePlan(plan);
		expect(result.ok).toBe(false);
		const errors = "errors" in result ? result.errors : [];
		expect(errors.join(" ")).toContain("cycle");
	});

	test("accepts diamond graph", () => {
		const plan = {
			nodes: [
				node({ id: "root" }),
				node({ id: "left", dependsOn: ["root"] }),
				node({ id: "right", dependsOn: ["root"] }),
				node({ id: "join", dependsOn: ["left", "right"] }),
			],
		};
		expect(validatePlan(plan)).toEqual({ ok: true });
		expect(planExecutionOrder(plan)).toEqual(["root", "left", "right", "join"]);
	});
});
