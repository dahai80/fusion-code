import { describe, expect, it } from "bun:test";
import { MultiEditTool } from "../../tools/MultiEditTool/MultiEditTool.js";
import { SyntheticOutputTool } from "../../tools/SyntheticOutputTool/SyntheticOutputTool.js";

// Ink crashes the whole session ("Text string ... must be rendered inside
// <Text> component") when any renderer hands a bare string to the message
// components. Regression: two live crashes via MultiEdit (error + result).
function expectJsx(out: unknown): void {
	expect(typeof out).not.toBe("string");
	expect(out).toHaveProperty("props");
}

describe("MultiEdit renderers", () => {
	it("error renderer returns a React element, never a bare string", () => {
		expectJsx(
			MultiEditTool.renderToolUseErrorMessage(
				"<tool_use_error>InputValidationError: MultiEdit failed due to the following issues: The required parameter `edits[0].file_path` is missing</tool_use_error>",
				{ verbose: false },
			),
		);
	});

	it("result renderer returns a React element ('1 edit applied' crash)", () => {
		expectJsx(
			MultiEditTool.renderToolResultMessage(
				{
					results: [{ success: true, filePath: "/tmp/a.ts" }],
				} as never,
				[],
				{ verbose: false },
			),
		);
	});

	it("rejected renderer returns a React element", () => {
		expectJsx(
			MultiEditTool.renderToolUseRejectedMessage(
				{ edits: [{ file_path: "/tmp/a.ts", old_string: "a", new_string: "b" }] } as never,
				{},
			),
		);
	});
});

describe("SyntheticOutputTool renderers", () => {
	it("rejected/error/result renderers return React elements", () => {
		expectJsx(SyntheticOutputTool.renderToolUseRejectedMessage());
		expectJsx(SyntheticOutputTool.renderToolUseErrorMessage());
		expectJsx(SyntheticOutputTool.renderToolResultMessage("done"));
	});
});
