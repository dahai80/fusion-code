import { afterEach, describe, expect, test } from "bun:test";
import {
	checkEditDiscipline,
	clearEditDiscipline,
	noteCommand,
	noteSkillInvokedForDiscipline,
	reviewContractUnmet,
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
		noteCommand("bun test src/__tests__/");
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

	test("reviewContractUnmet: met after code-review skill, unmet after plain edits", () => {
		for (let i = 0; i < 4; i++) checkEditDiscipline("/repo/src/a.ts");
		expect(reviewContractUnmet()).toBe(true);
		clearEditDiscipline();
		for (let i = 0; i < 4; i++) checkEditDiscipline("/repo/src/a.ts");
		noteSkillInvokedForDiscipline("/code-review");
		expect(reviewContractUnmet()).toBe(false);
	});

	test("reviewContractUnmet: below threshold is not unmet", () => {
		checkEditDiscipline("/repo/src/a.ts");
		expect(reviewContractUnmet()).toBe(false);
	});
});
