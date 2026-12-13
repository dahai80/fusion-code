import { isEnvDefinedFalsy, isEnvTruthy } from "../../utils/envUtils.js";
import { AGENT_TOOL_NAME } from "../AgentTool/constants.js";
import { BASH_TOOL_NAME } from "../BashTool/toolName.js";
import { FILE_EDIT_TOOL_NAME } from "../FileEditTool/constants.js";
import { FILE_READ_TOOL_NAME } from "../FileReadTool/prompt.js";
import { FILE_WRITE_TOOL_NAME } from "../FileWriteTool/prompt.js";
import { GLOB_TOOL_NAME } from "../GlobTool/prompt.js";
import { GREP_TOOL_NAME } from "../GrepTool/prompt.js";
import { NOTEBOOK_EDIT_TOOL_NAME } from "../NotebookEditTool/constants.js";

export const REPL_TOOL_NAME = "REPL";

/**
 * REPL mode is default-on for ants in the interactive CLI (opt out with
 * FUSION_CODE_REPL=0). FUSION_CODE_REPL=1 forces it on for any build;
 * the legacy FUSION_REPL_MODE=1 also forces it on.
 *
 * SDK entrypoints (sdk-ts, sdk-py, sdk-cli) are NOT defaulted on — SDK
 * consumers script direct tool calls (Bash, Read, etc.) and REPL mode
 * hides those tools. USER_TYPE is a build-time --define, so the ant-native
 * binary would otherwise force REPL mode on every SDK subprocess regardless
 * of the env the caller passes.
 */
export function isReplModeEnabled(): boolean {
	if (isEnvDefinedFalsy(process.env.FUSION_CODE_REPL)) return false;
	if (isEnvTruthy(process.env.FUSION_CODE_REPL)) return true;
	if (isEnvTruthy(process.env.FUSION_REPL_MODE)) return true;
	return (
		process.env.USER_TYPE === "ant" &&
		process.env.FUSION_CODE_ENTRYPOINT === "cli"
	);
}

/**
 * Tools that are only accessible via REPL when REPL mode is enabled.
 * When REPL mode is on, these tools are hidden from the assistant's direct use,
 * forcing the assistant to use REPL for batch operations.
 */
// Lazy: this module sits inside tool-constant import cycles (e.g.
// FileReadTool/prompt -> ... -> REPLTool/constants). Evaluating the Set at
// module body time TDZ-throws on the upstream constant when the cycle enters
// here mid-evaluation. Resolve on first access instead.
const replOnlyToolNames = () => [
	FILE_READ_TOOL_NAME,
	FILE_WRITE_TOOL_NAME,
	FILE_EDIT_TOOL_NAME,
	GLOB_TOOL_NAME,
	GREP_TOOL_NAME,
	BASH_TOOL_NAME,
	NOTEBOOK_EDIT_TOOL_NAME,
	AGENT_TOOL_NAME,
];
let replOnlyToolsSet: Set<string> | undefined;
export function getReplOnlyTools(): Set<string> {
	if (!replOnlyToolsSet) {
		replOnlyToolsSet = new Set(replOnlyToolNames());
	}
	return replOnlyToolsSet;
}
