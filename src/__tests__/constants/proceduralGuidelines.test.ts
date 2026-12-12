import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getProceduralGuidelinesSection } from "../../constants/prompts.js";

const ENV_KEY = "FUSION_CODE_GUIDELINES";

function writeJsonl(records: Array<Record<string, unknown>>): string {
	const dir = mkdtempSync(join(tmpdir(), "pg-test-"));
	const file = join(dir, "guidelines.jsonl");
	writeFileSync(file, records.map((r) => JSON.stringify(r)).join("\n"));
	return file;
}

function rec(mergeCount: number, probe?: string): Record<string, unknown> {
	return {
		guideline: `require::t${mergeCount}::test_a::test_b`,
		kind: "requirement",
		task: "t",
		merge_count: mergeCount,
		probe: probe ?? "valid",
		extra: "verifier test failed",
	};
}

describe("getProceduralGuidelinesSection", () => {
	afterEach(() => {
		delete process.env[ENV_KEY];
	});

	it("returns null when env var unset", () => {
		delete process.env[ENV_KEY];
		expect(getProceduralGuidelinesSection()).toBeNull();
	});

	it("returns null when file unreadable", () => {
		process.env[ENV_KEY] = "/nonexistent/guidelines.jsonl";
		expect(getProceduralGuidelinesSection()).toBeNull();
	});

	it("renders valid records sorted by merge_count desc", () => {
		const file = writeJsonl([rec(2), rec(9), rec(5)]);
		process.env[ENV_KEY] = file;
		const section = getProceduralGuidelinesSection();
		expect(section).toContain("# Procedural guidelines");
		expect(section).toContain("- [requirement x9] require::t9");
		expect(section).toContain("— verifier test failed");
		const idx9 = section.indexOf("t9");
		const idx5 = section.indexOf("t5");
		const idx2 = section.indexOf("t2");
		expect(idx9).toBeLessThan(idx5);
		expect(idx5).toBeLessThan(idx2);
		rmSync(file, { force: true });
	});

	it("skips records that are not env-probe valid", () => {
		const file = writeJsonl([rec(3, "unprobed"), rec(1, "stale")]);
		process.env[ENV_KEY] = file;
		expect(getProceduralGuidelinesSection()).toBeNull();
		rmSync(file, { force: true });
	});

	it("caps output at 40 lines", () => {
		const file = writeJsonl(Array.from({ length: 50 }, (_, i) => rec(i + 1)));
		process.env[ENV_KEY] = file;
		const section = getProceduralGuidelinesSection();
		const bullets = section.split("\n").filter((l) => l.startsWith("- ["));
		expect(bullets).toHaveLength(40);
		expect(section).toContain("t50");
		expect(section).not.toContain("t10\n");
		rmSync(file, { force: true });
	});
});
