import { afterEach, describe, expect, test } from "bun:test";
import {
	checkDebugTrigger,
	clearDebugTriggerHistory,
	markSkillInvoked,
} from "../../../tools/BashTool/debugProcessGuard.js";

describe("debugProcessGuard", () => {
	afterEach(() => {
		clearDebugTriggerHistory();
	});

	test("first failure returns no reminder and no block", () => {
		expect(checkDebugTrigger("bun test", 1)).toEqual({
			reminder: null,
			shouldBlock: false,
		});
	});

	test("second identical failure returns the 4-phase reminder, no block", () => {
		checkDebugTrigger("bun test", 1);
		const { reminder, shouldBlock } = checkDebugTrigger("bun test", 1);
		expect(reminder).not.toBeNull();
		expect(reminder).toContain("failed 2 times in a row");
		expect(reminder).toContain("REPRODUCE");
		expect(reminder).toContain("VERIFY");
		expect(shouldBlock).toBe(false);
	});

	test("third identical failure blocks with the skill-invocation message", () => {
		checkDebugTrigger("bun test", 1);
		checkDebugTrigger("bun test", 1);
		const { reminder, shouldBlock } = checkDebugTrigger("bun test", 1);
		expect(shouldBlock).toBe(true);
		expect(reminder).toContain("BLOCKED");
		expect(reminder).toContain('skill: "systematic-debugging"');
		expect(reminder).toContain("block lifts once the skill has been invoked");
	});

	test("markSkillInvoked with the debug skill lifts the block", () => {
		checkDebugTrigger("bun test", 1);
		checkDebugTrigger("bun test", 1);
		expect(
			checkDebugTrigger("bun test", 1).shouldBlock,
		).toBe(true);
		markSkillInvoked("systematic-debugging");
		expect(
			checkDebugTrigger("bun test", 1).shouldBlock,
		).toBe(false);
	});

	test("markSkillInvoked accepts namespaced and slash forms", () => {
		checkDebugTrigger("make", 1);
		checkDebugTrigger("make", 1);
		expect(checkDebugTrigger("make", 1).shouldBlock).toBe(true);
		markSkillInvoked("/superpowers:systematic-debugging");
		expect(checkDebugTrigger("make", 1).shouldBlock).toBe(false);
	});

	test("other skill names do not lift the block", () => {
		checkDebugTrigger("bun test", 1);
		checkDebugTrigger("bun test", 1);
		checkDebugTrigger("bun test", 1);
		markSkillInvoked("tdd");
		expect(checkDebugTrigger("bun test", 1).shouldBlock).toBe(true);
	});

	test("success clears the command's failure history", () => {
		checkDebugTrigger("bun test", 1);
		expect(checkDebugTrigger("bun test", 0)).toEqual({
			reminder: null,
			shouldBlock: false,
		});
		// fresh failure after a fix attempt starts counting again
		expect(checkDebugTrigger("bun test", 1)).toEqual({
			reminder: null,
			shouldBlock: false,
		});
	});

	test("whitespace differences count as the same command", () => {
		checkDebugTrigger("bun  test auth", 1);
		expect(
			checkDebugTrigger("bun test auth", 1).reminder,
		).toContain("failed 2 times");
	});

	test("distinct failing commands are tracked independently", () => {
		checkDebugTrigger("bun test a", 1);
		expect(checkDebugTrigger("bun test b", 1).reminder).toBeNull();
		expect(
			checkDebugTrigger("bun test a", 1).reminder,
		).toContain("failed 2 times");
	});

	test("nonzero exits of different codes still count as failures", () => {
		checkDebugTrigger("make build", 2);
		expect(
			checkDebugTrigger("make build", 1).reminder,
		).toContain("failed 2 times");
	});
});
