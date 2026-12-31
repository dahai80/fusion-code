import { afterEach, describe, expect, test } from "bun:test";
import {
	checkDebugTrigger,
	clearDebugTriggerHistory,
} from "../../../tools/BashTool/debugProcessGuard.js";

describe("debugProcessGuard", () => {
	afterEach(() => {
		clearDebugTriggerHistory();
	});

	test("first failure returns null — no nudge yet", () => {
		expect(checkDebugTrigger("bun test", 1)).toBeNull();
	});

	test("second identical failure returns the 4-phase reminder", () => {
		checkDebugTrigger("bun test", 1);
		const reminder = checkDebugTrigger("bun test", 1);
		expect(reminder).not.toBeNull();
		expect(reminder).toContain("failed 2 times in a row");
		expect(reminder).toContain("REPRODUCE");
		expect(reminder).toContain("VERIFY");
	});

	test("whitespace differences count as the same command", () => {
		checkDebugTrigger("bun  test auth", 1);
		expect(checkDebugTrigger("bun test auth", 1)).toContain("failed 2 times");
	});

	test("success clears the command's failure history", () => {
		checkDebugTrigger("bun test", 1);
		expect(checkDebugTrigger("bun test", 0)).toBeNull();
		// fresh failure after a fix attempt starts counting again
		expect(checkDebugTrigger("bun test", 1)).toBeNull();
	});

	test("distinct failing commands are tracked independently", () => {
		checkDebugTrigger("bun test a", 1);
		expect(checkDebugTrigger("bun test b", 1)).toBeNull();
		expect(checkDebugTrigger("bun test a", 1)).toContain("failed 2 times");
	});

	test("nonzero exits of different codes still count as failures", () => {
		checkDebugTrigger("make build", 2);
		expect(checkDebugTrigger("make build", 1)).toContain("failed 2 times");
	});
});
