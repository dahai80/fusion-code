import type { ReactNode } from "react";
import { FallbackToolUseErrorMessage } from "../../components/FallbackToolUseErrorMessage.js";
import type { ToolResultBlockParam } from "../../types/messages-protocol.js";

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
