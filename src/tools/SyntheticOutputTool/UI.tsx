import type { ReactNode } from "react";
import { Text } from "../../ink.js";

// Renderers are placed raw inside a <Box> by the message components — bare
// string returns crash the Ink tree ("must be rendered inside <Text>").
export function renderToolUseRejectedMessage(): ReactNode {
	return <Text>Structured output rejected</Text>;
}

export function renderToolUseErrorMessage(): ReactNode {
	return <Text>Structured output error</Text>;
}

export function renderToolResultMessage(output: string): ReactNode {
	return <Text>{output}</Text>;
}
