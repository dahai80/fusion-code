// biome-ignore-all assist/source/organizeImports: ANT-ONLY import markers must not be reordered
// feature import removed - no more feature-gated entries
import { TASK_OUTPUT_TOOL_NAME } from "../tools/TaskOutputTool/constants.js";
import { EXIT_PLAN_MODE_V2_TOOL_NAME } from "../tools/ExitPlanModeTool/constants.js";
import { ENTER_PLAN_MODE_TOOL_NAME } from "../tools/EnterPlanModeTool/constants.js";
import { AGENT_TOOL_NAME } from "../tools/AgentTool/constants.js";
import { ASK_USER_QUESTION_TOOL_NAME } from "../tools/AskUserQuestionTool/prompt.js";
import { TASK_STOP_TOOL_NAME } from "../tools/TaskStopTool/prompt.js";
import { FILE_READ_TOOL_NAME } from "../tools/FileReadTool/prompt.js";
import { WEB_SEARCH_TOOL_NAME } from "../tools/WebSearchTool/prompt.js";
import { TODO_WRITE_TOOL_NAME } from "../tools/TodoWriteTool/constants.js";
import { GREP_TOOL_NAME } from "../tools/GrepTool/prompt.js";
import { WEB_FETCH_TOOL_NAME } from "../tools/WebFetchTool/prompt.js";
import { GLOB_TOOL_NAME } from "../tools/GlobTool/prompt.js";
import { SHELL_TOOL_NAMES } from "../utils/shell/shellToolUtils.js";
import { FILE_EDIT_TOOL_NAME } from "../tools/FileEditTool/constants.js";
import { FILE_WRITE_TOOL_NAME } from "../tools/FileWriteTool/prompt.js";
import { NOTEBOOK_EDIT_TOOL_NAME } from "../tools/NotebookEditTool/constants.js";
import { SKILL_TOOL_NAME } from "../tools/SkillTool/constants.js";
import { SEND_MESSAGE_TOOL_NAME } from "../tools/SendMessageTool/constants.js";
import { TASK_CREATE_TOOL_NAME } from "../tools/TaskCreateTool/constants.js";
import { TASK_GET_TOOL_NAME } from "../tools/TaskGetTool/constants.js";
import { TASK_LIST_TOOL_NAME } from "../tools/TaskListTool/constants.js";
import { TASK_UPDATE_TOOL_NAME } from "../tools/TaskUpdateTool/constants.js";
import { TOOL_SEARCH_TOOL_NAME } from "../tools/ToolSearchTool/prompt.js";
import { SYNTHETIC_OUTPUT_TOOL_NAME } from "../tools/SyntheticOutputTool/SyntheticOutputTool.js";
import { ENTER_WORKTREE_TOOL_NAME } from "../tools/EnterWorktreeTool/constants.js";
import { EXIT_WORKTREE_TOOL_NAME } from "../tools/ExitWorktreeTool/constants.js";
// WorkflowTool removed - cloud-only
// ScheduleCronTool removed - cloud-only

// All Sets below are lazy: this module imports tool-name constants from
// nearly every tool dir, and several of those sit in import cycles. Building
// the Sets at module body time TDZ-throws when the cycle enters here
// mid-evaluation. Resolve on first access instead.

let allAgentDisallowedToolsSet: Set<string> | undefined;
export function getAllAgentDisallowedTools(): Set<string> {
	if (!allAgentDisallowedToolsSet) {
		allAgentDisallowedToolsSet = new Set([
			TASK_OUTPUT_TOOL_NAME,
			EXIT_PLAN_MODE_V2_TOOL_NAME,
			ENTER_PLAN_MODE_TOOL_NAME,
			// Allow Agent tool for agents when user is ant (enables nested agents)
			...(process.env.USER_TYPE === "ant" ? [] : [AGENT_TOOL_NAME]),
			ASK_USER_QUESTION_TOOL_NAME,
			TASK_STOP_TOOL_NAME,
			// WorkflowTool removed - cloud-only
		]);
	}
	return allAgentDisallowedToolsSet;
}

let customAgentDisallowedToolsSet: Set<string> | undefined;
export function getCustomAgentDisallowedTools(): Set<string> {
	if (!customAgentDisallowedToolsSet) {
		customAgentDisallowedToolsSet = new Set(getAllAgentDisallowedTools());
	}
	return customAgentDisallowedToolsSet;
}

/*
 * Async Agent Tool Availability Status (Source of Truth)
 */
let asyncAgentAllowedToolsSet: Set<string> | undefined;
export function getAsyncAgentAllowedTools(): Set<string> {
	if (!asyncAgentAllowedToolsSet) {
		asyncAgentAllowedToolsSet = new Set([
			FILE_READ_TOOL_NAME,
			WEB_SEARCH_TOOL_NAME,
			TODO_WRITE_TOOL_NAME,
			GREP_TOOL_NAME,
			WEB_FETCH_TOOL_NAME,
			GLOB_TOOL_NAME,
			...SHELL_TOOL_NAMES,
			FILE_EDIT_TOOL_NAME,
			FILE_WRITE_TOOL_NAME,
			NOTEBOOK_EDIT_TOOL_NAME,
			SKILL_TOOL_NAME,
			SYNTHETIC_OUTPUT_TOOL_NAME,
			TOOL_SEARCH_TOOL_NAME,
			ENTER_WORKTREE_TOOL_NAME,
			EXIT_WORKTREE_TOOL_NAME,
		]);
	}
	return asyncAgentAllowedToolsSet;
}
/**
 * Tools allowed only for in-process teammates (not general async agents).
 * These are injected by inProcessRunner.ts and allowed through filterToolsForAgent
 * via isInProcessTeammate() check.
 */
let inProcessTeammateAllowedToolsSet: Set<string> | undefined;
export function getInProcessTeammateAllowedTools(): Set<string> {
	if (!inProcessTeammateAllowedToolsSet) {
		inProcessTeammateAllowedToolsSet = new Set([
			TASK_CREATE_TOOL_NAME,
			TASK_GET_TOOL_NAME,
			TASK_LIST_TOOL_NAME,
			TASK_UPDATE_TOOL_NAME,
			SEND_MESSAGE_TOOL_NAME,
			// ScheduleCronTool removed - cloud-only
		]);
	}
	return inProcessTeammateAllowedToolsSet;
}

/*
 * BLOCKED FOR ASYNC AGENTS:
 * - AgentTool: Blocked to prevent recursion
 * - TaskOutputTool: Blocked to prevent recursion
 * - ExitPlanModeTool: Plan mode is a main thread abstraction.
 * - TaskStopTool: Requires access to main thread task state.
 * - TungstenTool: Removed (cloud-only).
 *
 * ENABLE LATER (NEED WORK):
 * - MCPTool: TBD
 * - ListMcpResourcesTool: TBD
 * - ReadMcpResourceTool: TBD
 */

/**
 * Tools allowed in coordinator mode - only output and agent management tools for the coordinator
 */
let coordinatorModeAllowedToolsSet: Set<string> | undefined;
export function getCoordinatorModeAllowedTools(): Set<string> {
	if (!coordinatorModeAllowedToolsSet) {
		coordinatorModeAllowedToolsSet = new Set([
			AGENT_TOOL_NAME,
			TASK_STOP_TOOL_NAME,
			SEND_MESSAGE_TOOL_NAME,
			SYNTHETIC_OUTPUT_TOOL_NAME,
		]);
	}
	return coordinatorModeAllowedToolsSet;
}
