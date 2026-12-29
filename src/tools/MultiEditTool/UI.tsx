import type { ReactNode } from "react";
import { Text } from "../../ink.js";
import { FallbackToolUseErrorMessage } from "../../components/FallbackToolUseErrorMessage.js";
import type { ToolResultBlockParam } from "../../types/messages-protocol.js";
import type { MultiEditInput, MultiEditOutput } from "./types.js";

// Error output must render as a React element — a bare string return crashes
// the Ink tree ("must be rendered inside <Text> component"). Same pattern as
// FileWriteTool/UI.tsx.
export function renderToolUseErrorMessage(
	result: ToolResultBlockParam["content"],
	{
		verbose,
	}: {
		verbose: boolean;
	},
): ReactNode {
	return <FallbackToolUseErrorMessage result={result} verbose={verbose} />;
}

// Result/rejected renderers are placed raw inside a <Box> by
// UserToolSuccessMessage/UserToolRejectMessage — bare strings crash there too.
export function renderToolResultMessage(
	data: MultiEditOutput,
	_progress: unknown[],
	{
		verbose: _verbose,
	}: {
		verbose: boolean;
	},
): ReactNode {
	const succeeded = data.results.filter((r) => r.success).length;
	const failed = data.results.filter((r) => !r.success).length;
	const parts: string[] = [];
	if (succeeded > 0) {
		parts.push(`${succeeded} edit${succeeded > 1 ? "s" : ""} applied`);
	}
	if (failed > 0) {
		parts.push(`${failed} edit${failed > 1 ? "s" : ""} failed`);
	}
	return <Text>{parts.join(", ") || "No edits applied"}</Text>;
}

export function renderToolUseRejectedMessage(
	input: MultiEditInput,
	_options: unknown,
): ReactNode {
	return <Text>MultiEdit rejected ({input.edits.length} edits)</Text>;
}
