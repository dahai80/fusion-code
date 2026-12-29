import { describe, expect, it } from "bun:test";
import {
	EFFORT_LEVELS,
	getEffortLevelDescription,
	isEffortLevel,
	parseEffortValue,
	toPersistableEffort,
} from "../../utils/effort.js";
import { shouldInferenceConfigCommandBeImmediate } from "../../utils/immediateCommand.js";

describe("xhigh effort level", () => {
	it("is a member of EFFORT_LEVELS", () => {
		expect(EFFORT_LEVELS).toContain("xhigh");
	});

	it("parses and validates as an effort level", () => {
		expect(isEffortLevel("xhigh")).toBe(true);
		expect(parseEffortValue("xhigh")).toBe("xhigh");
	});

	it("persists for external users (unlike max)", () => {
		expect(toPersistableEffort("xhigh")).toBe("xhigh");
	});

	it("has a user-facing description", () => {
		const desc = getEffortLevelDescription("xhigh");
		expect(typeof desc).toBe("string");
		expect(desc.length).toBeGreaterThan(0);
	});
});

describe("inference-config immediacy", () => {
	it("executes /effort immediately during a running query by default", () => {
		expect(shouldInferenceConfigCommandBeImmediate()).toBe(true);
	});
});
