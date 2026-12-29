import { describe, expect, it } from "bun:test";
import { MultiEditTool } from "../../tools/MultiEditTool/MultiEditTool.js";

describe("MultiEdit error rendering", () => {
	it("returns a React element, never a bare string (Ink Text crash)", () => {
		const out = MultiEditTool.renderToolUseErrorMessage(
			"<tool_use_error>InputValidationError: MultiEdit failed due to the following issues: The required parameter `edits[0].file_path` is missing</tool_use_error>",
			{ verbose: false },
		);
		expect(typeof out).not.toBe("string");
		expect(out).toHaveProperty("props");
	});
});
