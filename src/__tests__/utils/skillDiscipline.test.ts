import { afterEach, describe, expect, test } from "bun:test";
import {
	checkEditDiscipline,
	clearEditDiscipline,
	completionContractFindings,
	noteCommand,
	noteSkillInvokedForDiscipline,
} from "../../utils/skillDiscipline.js";

describe("skillDiscipline", () => {
	afterEach(() => {
		clearEditDiscipline();
	});

	test("no reminder below the edit threshold", () => {
		for (let i = 0; i < 3; i++) {
			expect(checkEditDiscipline("/repo/src/a.ts")).toBeNull();
		}
	});

	test("reminder fires at threshold with no test signal, only once", () => {
		let reminder: string | null = null;
		for (let i = 0; i < 4; i++) {
			reminder = checkEditDiscipline("/repo/src/a.ts");
			if (i < 3) expect(reminder).toBeNull();
		}
		expect(reminder).toContain("Edit-discipline reminder");
		expect(reminder).toContain("tdd skill");
		expect(reminder).toContain("verify");
		// once only
		expect(checkEditDiscipline("/repo/src/b.ts")).toBeNull();
	});

	test("a test-like Bash command suppresses the reminder", () => {
		noteCommand("bun test src/__tests__/", 0);
		for (let i = 0; i < 5; i++) {
			expect(checkEditDiscipline("/repo/src/a.ts")).toBeNull();
		}
	});

	test("editing a test file counts as test signal", () => {
		checkEditDiscipline("/repo/src/a.ts");
		checkEditDiscipline("/repo/src/a.test.ts");
		for (let i = 0; i < 4; i++) {
			expect(checkEditDiscipline("/repo/src/b.ts")).toBeNull();
		}
	});

	test("invoking tdd/verify/systematic-debugging suppresses the reminder", () => {
		noteSkillInvokedForDiscipline("verify");
		for (let i = 0; i < 5; i++) {
			expect(checkEditDiscipline("/repo/src/a.ts")).toBeNull();
		}
	});

	test("namespaced skill forms count", () => {
		noteSkillInvokedForDiscipline("superpowers:systematic-debugging");
		for (let i = 0; i < 5; i++) {
			expect(checkEditDiscipline("/repo/src/a.ts")).toBeNull();
		}
	});

	test("unrelated skills do not suppress the reminder", () => {
		noteSkillInvokedForDiscipline("simplify");
		checkEditDiscipline("/repo/src/a.ts");
		checkEditDiscipline("/repo/src/a.ts");
		checkEditDiscipline("/repo/src/a.ts");
		expect(checkEditDiscipline("/repo/src/b.ts")).toContain(
			"Edit-discipline reminder",
		);
	});

	test("non-test commands never advance the failure ladder", () => {
		for (let i = 0; i < 8; i++) {
			expect(noteCommand("ls -la", 1)).toBeNull();
		}
	});

	test("test-failure ladder: silent under 3, reminder at 3, block at 5", () => {
		expect(noteCommand("bun test", 1)).toBeNull();
		expect(noteCommand("bun test", 1)).toBeNull();
		expect(noteCommand("bun test", 1)?.reminder).toContain(
			"Test-discipline reminder",
		);
		expect(noteCommand("bun test", 1)?.shouldBlock).toBeUndefined();
		const blocked = noteCommand("bun test", 1);
		expect(blocked?.shouldBlock).toBe(true);
		expect(blocked?.reminder).toContain("systematic-debugging");
	});

	test("a passing test resets the failure ladder", () => {
		noteCommand("bun test", 1);
		noteCommand("bun test", 1);
		expect(noteCommand("bun test", 0)).toBeNull();
		expect(noteCommand("bun test", 1)).toBeNull();
	});

	test("invoking a process skill lifts the failure ladder", () => {
		noteCommand("bun test", 1);
		noteCommand("bun test", 1);
		noteCommand("bun test", 1);
		noteSkillInvokedForDiscipline("superpowers:systematic-debugging");
		expect(noteCommand("bun test", 1)).toBeNull();
	});

	test("findings: below threshold is always clean", () => {
		checkEditDiscipline("/repo/src/a.ts");
		expect(completionContractFindings()).toEqual([]);
	});

	test("findings: 4+ plain edits report review and verify", () => {
		for (let i = 0; i < 4; i++) checkEditDiscipline("/repo/src/a.ts");
		const findings = completionContractFindings();
		expect(findings).toHaveLength(2);
		expect(findings[0]).toContain("code-review skill");
		expect(findings[1]).toContain("verification skill");
	});

	test("findings: code-review skill clears the review finding only", () => {
		for (let i = 0; i < 4; i++) checkEditDiscipline("/repo/src/a.ts");
		noteSkillInvokedForDiscipline("/code-review");
		const findings = completionContractFindings();
		expect(findings).toHaveLength(1);
		expect(findings[0]).toContain("verification skill");
	});

	test("findings: running tests clears the verify finding", () => {
		for (let i = 0; i < 4; i++) checkEditDiscipline("/repo/src/a.ts");
		noteCommand("bun test", 1);
		const findings = completionContractFindings();
		expect(findings).toHaveLength(1);
		expect(findings[0]).toContain("code-review skill");
	});
});
