import { describe, expect, it } from "bun:test";
import { terminalResultEventSubtype } from "../../QueryEngine.js";

describe("terminal result event subtype", () => {
	it("maps a healthy terminal turn to success", () => {
		expect(terminalResultEventSubtype(false)).toBe("success");
	});

	it("maps an API-error terminal turn to error_during_execution, never success", () => {
		expect(terminalResultEventSubtype(true)).toBe("error_during_execution");
	});
});
