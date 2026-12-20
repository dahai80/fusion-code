import last from "lodash-es/last.js";
import {
	getSessionId,
	isSessionPersistenceDisabled,
} from "src/bootstrap/state.js";
import type { SDKMessage } from "src/entrypoints/sdk/types.js";
import type { ToolUseBlock } from "src/types/messages-protocol.js";
import type { CanUseToolFn } from "../hooks/useCanUseTool.js";
import { runTools } from "../services/tools/index.js";
import { findToolByName, type Tool, type Tools } from "../Tool.js";
import { BASH_TOOL_NAME } from "../tools/BashTool/toolName.js";
import { FILE_EDIT_TOOL_NAME } from "../tools/FileEditTool/constants.js";
import type { Input as FileReadInput } from "../tools/FileReadTool/FileReadTool.js";
import {
	FILE_READ_TOOL_NAME,
	FILE_UNCHANGED_STUB,
} from "../tools/FileReadTool/prompt.js";
import { FILE_WRITE_TOOL_NAME } from "../tools/FileWriteTool/prompt.js";
import type { Message } from "../types/message.js";
import type { OrphanedPermission } from "../types/textInputTypes.js";
import type { AgentToolProgress, SkillToolProgress } from "../types/tools.js";
import { logForDebugging } from "./debug.js";
import { isEnvTruthy } from "./envUtils.js";
import { isFsInaccessible } from "./errors.js";
import { getFileModificationTime, stripLineNumberPrefix } from "./file.js";
import { readFileSyncWithMetadata } from "./fileRead.js";
import {
	createFileStateCacheWithSizeLimit,
	type FileStateCache,
} from "./fileStateCache.js";
import { isNotEmptyMessage, normalizeMessages } from "./messages.js";
import { expandPath } from "./path.js";
import type {
	inputSchema as permissionToolInputSchema,
	outputSchema as permissionToolOutputSchema,
} from "./permissions/PermissionPromptToolResultSchema.js";
import type { ProcessUserInputContext } from "./processUserInput/processUserInput.js";
import { recordTranscript } from "./sessionStorage.js";

export type PermissionPromptTool = Tool<
	ReturnType<typeof permissionToolInputSchema>,
	ReturnType<typeof permissionToolOutputSchema>
>;

// Small cache size for ask operations which typically access few files
// during permission prompts or limited tool operations
const ASK_READ_FILE_STATE_CACHE_SIZE = 10;

/**
 * Checks if the result should be considered successful based on the last message.
 * Returns true if:
 * - Last message is assistant with text/thinking content
 * - Last message is user with only tool_result blocks
 * - Last message is the user prompt but the API completed with end_turn
 *   (model chose to emit no content blocks)
 */
export function isResultSuccessful(
	message: Message | undefined,
	stopReason: string | null = null,
): message is Message {
	if (!message) return false;

	if (message.type === "assistant") {
		const lastContent = last(message.message.content);
		return (
			lastContent?.type === "text" ||
			lastContent?.type === "thinking" ||
			lastContent?.type === "redacted_thinking"
		);
	}

	if (message.type === "user") {
		// Check if all content blocks are tool_result type
		const content = message.message.content;
		if (
			Array.isArray(content) &&
			content.length > 0 &&
			content.every((block) => "type" in block && block.type === "tool_result")
		) {
			return true;
		}
	}

	// Carve-out: API completed (message_delta set stop_reason) but yielded
	// no assistant content — last(messages) is still this turn's prompt.
	// claude.ts:2026 recognizes end_turn-with-zero-content-blocks as
	// legitimate and passes through without throwing. Observed on
	// task_notification drain turns: model returns stop_reason=end_turn,
	// outputTokens=4, textContentLength=0 — it saw the subagent result
	// and decided nothing needed saying. Without this, QueryEngine emits
	// error_during_execution with errors[] = the entire process's
	// accumulated logError() buffer. Covers both string-content and
	// text-block-content user prompts, and any other non-passing shape.
	return stopReason === "end_turn";
}

// Track last sent time for tool progress messages per tool use ID
// Keep only the last 100 entries to prevent unbounded growth
const MAX_TOOL_PROGRESS_TRACKING_ENTRIES = 100;
const TOOL_PROGRESS_THROTTLE_MS = 30000;
const toolProgressLastSentTime = new Map<string, number>();

export function* normalizeMessage(message: Message): Generator<SDKMessage> {
	switch (message.type) {
		case "assistant":
			for (const _ of normalizeMessages([message])) {
				// Skip empty messages (e.g., "(no content)") that shouldn't be output to SDK
				if (!isNotEmptyMessage(_)) {
					continue;
				}
				yield {
					type: "assistant",
					message: _.message,
					parent_tool_use_id: null,
					session_id: getSessionId(),
					uuid: _.uuid,
					error: _.error,
				};
			}
			return;
		case "progress":
			if (
				message.data.type === "agent_progress" ||
				message.data.type === "skill_progress"
			) {
				const progressData = message.data as
					| AgentToolProgress
					| SkillToolProgress; // log: fix TS2339
				for (const _ of normalizeMessages([progressData.message])) {
					switch (_.type) {
						case "assistant":
							// Skip empty messages (e.g., "(no content)") that shouldn't be output to SDK
							if (!isNotEmptyMessage(_)) {
								break;
							}
							yield {
								type: "assistant",
								message: _.message,
								parent_tool_use_id: message.parentToolUseID,
								session_id: getSessionId(),
								uuid: _.uuid,
								error: _.error,
							};
							break;
						case "user":
							yield {
								type: "user",
								message: _.message,
								parent_tool_use_id: message.parentToolUseID,
								session_id: getSessionId(),
								uuid: _.uuid,
								timestamp: _.timestamp,
								isSynthetic: _.isMeta || _.isVisibleInTranscriptOnly,
								tool_use_result: _.mcpMeta
									? { content: _.toolUseResult, ..._.mcpMeta }
									: _.toolUseResult,
							};
							break;
					}
				}
			} else if (
				message.data.type === "bash_progress" ||
				message.data.type === "powershell_progress"
			) {
				// Filter bash progress to send only one per minute
				// Only emit for Fusion-Code Remote for now
				if (
					!isEnvTruthy(process.env.FUSION_CODE_REMOTE) &&
					!process.env.FUSION_CODE_CONTAINER_ID
				) {
					break;
				}

				// Use parentToolUseID as the key since toolUseID changes for each progress message
				const trackingKey = message.parentToolUseID;
				const now = Date.now();
				const lastSent = toolProgressLastSentTime.get(trackingKey) || 0;
				const timeSinceLastSent = now - lastSent;

				// Send if at least 30 seconds have passed since last update
				if (timeSinceLastSent >= TOOL_PROGRESS_THROTTLE_MS) {
					// Remove oldest entry if we're at capacity (LRU eviction)
					if (
						toolProgressLastSentTime.size >= MAX_TOOL_PROGRESS_TRACKING_ENTRIES
					) {
						const firstKey = toolProgressLastSentTime.keys().next().value;
						if (firstKey !== undefined) {
							toolProgressLastSentTime.delete(firstKey);
						}
					}

					toolProgressLastSentTime.set(trackingKey, now);
					yield {
						type: "tool_progress",
						tool_use_id: message.toolUseID,
						tool_name:
							message.data.type === "bash_progress" ? "Bash" : "PowerShell",
						parent_tool_use_id: message.parentToolUseID,
						elapsed_time_seconds: message.data.elapsedTimeSeconds,
						task_id: message.data.taskId,
						session_id: getSessionId(),
						uuid: message.uuid,
					};
				}
			}
			break;
		case "user":
			for (const _ of normalizeMessages([message])) {
				yield {
					type: "user",
					message: _.message,
					parent_tool_use_id: null,
					session_id: getSessionId(),
					uuid: _.uuid,
					timestamp: _.timestamp,
					isSynthetic: _.isMeta || _.isVisibleInTranscriptOnly,
					tool_use_result: _.mcpMeta
						? { content: _.toolUseResult, ..._.mcpMeta }
						: _.toolUseResult,
				};
			}
			return;
		default:
		// yield nothing
	}
}

export async function* handleOrphanedPermission(
	orphanedPermission: OrphanedPermission,
	tools: Tools,
	mutableMessages: Message[],
	processUserInputContext: ProcessUserInputContext,
): AsyncGenerator<SDKMessage, void, unknown> {
	const persistSession = !isSessionPersistenceDisabled();
	const { permissionResult, assistantMessage } = orphanedPermission;
	const toolUseID = (permissionResult as Record<string, unknown>).toolUseID as
		| string
		| undefined; // log: fix TS2339

	if (!toolUseID) {
		return;
	}

	const content = assistantMessage.message.content;
	let toolUseBlock: ToolUseBlock | undefined;
	if (Array.isArray(content)) {
		for (const block of content) {
			if (block.type === "tool_use" && block.id === toolUseID) {
				toolUseBlock = block as ToolUseBlock;
				break;
			}
		}
	}

	if (!toolUseBlock) {
		return;
	}

	const toolName = toolUseBlock.name;
	const toolInput = toolUseBlock.input;

	const toolDefinition = findToolByName(tools, toolName);
	if (!toolDefinition) {
		return;
	}

	// Create ToolUseBlock with the updated input if permission was allowed
	let finalInput = toolInput;
	if (permissionResult.behavior === "allow") {
		if (permissionResult.updatedInput !== undefined) {
			finalInput = permissionResult.updatedInput;
		} else {
			logForDebugging(
				`Orphaned permission for ${toolName}: updatedInput is undefined, falling back to original tool input`,
				{ level: "warn" },
			);
		}
	}
	const finalToolUseBlock: ToolUseBlock = {
		...toolUseBlock,
		input: finalInput,
	};

	const canUseTool: CanUseToolFn = async () => {
		if (permissionResult.behavior === "allow") {
			return {
				behavior: "allow" as const,
				updatedInput: permissionResult.updatedInput,
				decisionReason: {
					type: "mode" as const,
					mode: "default" as const,
				},
			};
		}
		if (permissionResult.behavior === "deny") {
			return {
				behavior: "deny" as const,
				message: permissionResult.message ?? "Permission denied",
				decisionReason: {
					type: "mode" as const,
					mode: "default" as const,
				},
			};
		}
		return {
			behavior: "ask" as const,
			message: permissionResult.message ?? "",
			updatedInput: permissionResult.updatedInput,
			decisionReason: {
				type: "mode" as const,
				mode: "default" as const,
			},
		};
	};

	// Add the assistant message with tool_use to messages BEFORE executing
	// so the conversation history is complete (tool_use -> tool_result).
	//
	// On CCR resume, mutableMessages is seeded from the transcript and may already
	// contain this tool_use. Pushing again would make normalizeMessagesForAPI merge
	// same-ID assistants (concatenating content) and produce a duplicate tool_use
	// ID, which the API rejects with "tool_use ids must be unique".
	//
	// Check for the specific tool_use_id rather than message.id: streaming yields
	// each content block as a separate AssistantMessage sharing one message.id, so
	// a [text, tool_use] response lands as two entries. filterUnresolvedToolUses may
	// strip the tool_use entry but keep the text one; an id-based check would then
	// wrongly skip the push while runTools below still executes, orphaning the result.
	const alreadyPresent = mutableMessages.some(
		(m) =>
			m.type === "assistant" &&
			Array.isArray(m.message.content) &&
			m.message.content.some(
				(b) => b.type === "tool_use" && "id" in b && b.id === toolUseID,
			),
	);
	if (!alreadyPresent) {
		mutableMessages.push(assistantMessage);
		if (persistSession) {
			await recordTranscript(mutableMessages);
		}
	}

	const sdkAssistantMessage: SDKMessage = {
		...assistantMessage,
		session_id: getSessionId(),
		parent_tool_use_id: null,
	} as SDKMessage;
	yield sdkAssistantMessage;

	// Execute the tool - errors are handled internally by runToolUse
	for await (const update of runTools(
		[finalToolUseBlock],
		[assistantMessage],
		canUseTool,
		processUserInputContext,
	)) {
		if (update.message) {
			mutableMessages.push(update.message);
			if (persistSession) {
				await recordTranscript(mutableMessages);
			}

			const sdkMessage: SDKMessage = {
				...update.message,
				session_id: getSessionId(),
				parent_tool_use_id: null,
			} as SDKMessage;

			yield sdkMessage;
		}
	}
}

// Create a function to extract read files from messages
export function extractReadFilesFromMessages(
	messages: Message[],
	cwd: string,
	maxSize: number = ASK_READ_FILE_STATE_CACHE_SIZE,
): FileStateCache {
	const cache = createFileStateCacheWithSizeLimit(maxSize);

	// First pass: find all FileReadTool/FileWriteTool/FileEditTool uses in assistant messages
	const fileReadToolUseIds = new Map<string, string>(); // toolUseId -> filePath
	const fileWriteToolUseIds = new Map<
		string,
		{ filePath: string; content: string }
	>(); // toolUseId -> { filePath, content }
	const fileEditToolUseIds = new Map<string, string>(); // toolUseId -> filePath

	for (const message of messages) {
		if (
			message.type === "assistant" &&
			Array.isArray(message.message.content)
		) {
			for (const content of message.message.content) {
				if (
					content.type === "tool_use" &&
					content.name === FILE_READ_TOOL_NAME
				) {
					// Extract file_path from the tool use input
					const input = content.input as FileReadInput | undefined;
					// Ranged reads are not added to the cache.
					if (
						input?.file_path &&
						input?.offset === undefined &&
						input?.limit === undefined
					) {
						// Normalize to absolute path for consistent cache lookups
						const absolutePath = expandPath(input.file_path, cwd);
						fileReadToolUseIds.set(content.id, absolutePath);
					}
				} else if (
					content.type === "tool_use" &&
					content.name === FILE_WRITE_TOOL_NAME
				) {
					// Extract file_path and content from the Write tool use input
					const input = content.input as
						| { file_path?: string; content?: string }
						| undefined;
					if (input?.file_path && input?.content) {
						// Normalize to absolute path for consistent cache lookups
						const absolutePath = expandPath(input.file_path, cwd);
						fileWriteToolUseIds.set(content.id, {
							filePath: absolutePath,
							content: input.content,
						});
					}
				} else if (
					content.type === "tool_use" &&
					content.name === FILE_EDIT_TOOL_NAME
				) {
					// Edit's input has old_string/new_string, not the resulting content.
					// Track the path so the second pass can read current disk state.
					const input = content.input as { file_path?: string } | undefined;
					if (input?.file_path) {
						const absolutePath = expandPath(input.file_path, cwd);
						fileEditToolUseIds.set(content.id, absolutePath);
					}
				}
			}
		}
	}

	// Second pass: find corresponding tool results and extract content
	for (const message of messages) {
		if (message.type === "user" && Array.isArray(message.message.content)) {
			for (const content of message.message.content) {
				if (content.type === "tool_result" && content.tool_use_id) {
					// Handle Read tool results
					const readFilePath = fileReadToolUseIds.get(content.tool_use_id);
					if (
						readFilePath &&
						typeof content.content === "string" &&
						// Dedup stubs contain no file content — the earlier real Read
						// already cached it. Chronological last-wins would otherwise
						// overwrite the real entry with stub text.
						!content.content.startsWith(FILE_UNCHANGED_STUB)
					) {
						// Remove system-reminder blocks from the content
						const processedContent = content.content.replace(
							/<system-reminder>[\s\S]*?<\/system-reminder>/g,
							"",
						);

						// Extract the actual file content from the tool result
						// Tool results for text files contain line numbers, we need to strip those
						const fileContent = processedContent
							.split("\n")
							.map(stripLineNumberPrefix)
							.join("\n")
							.trim();

						// Cache the file content with the message timestamp
						if (message.timestamp) {
							const timestamp = new Date(message.timestamp).getTime();
							cache.set(readFilePath, {
								content: fileContent,
								timestamp,
								offset: undefined,
								limit: undefined,
							});
						}
					}

					// Handle Write tool results - use content from the tool input
					const writeToolData = fileWriteToolUseIds.get(content.tool_use_id);
					if (writeToolData && message.timestamp) {
						const timestamp = new Date(message.timestamp).getTime();
						cache.set(writeToolData.filePath, {
							content: writeToolData.content,
							timestamp,
							offset: undefined,
							limit: undefined,
						});
					}

					// Handle Edit tool results — post-edit content isn't in the
					// tool_use input (only old_string/new_string) nor fully in the
					// result (only a snippet). Read from disk now, using actual mtime
					// so getChangedFiles's mtime check passes on the next turn.
					//
					// Callers seed the cache once at process start (print.ts --resume,
					// Cowork cold-restart per turn), so disk content at extraction time
					// IS the post-edit state. No dedup: processing every Edit preserves
					// last-wins semantics when Read/Write interleave (Edit→Read→Edit).
					const editFilePath = fileEditToolUseIds.get(content.tool_use_id);
					if (editFilePath && content.is_error !== true) {
						try {
							const { content: diskContent } =
								readFileSyncWithMetadata(editFilePath);
							cache.set(editFilePath, {
								content: diskContent,
								timestamp: getFileModificationTime(editFilePath),
								offset: undefined,
								limit: undefined,
							});
						} catch (e: unknown) {
							if (!isFsInaccessible(e)) {
								throw e;
							}
							// File deleted or inaccessible since the Edit — skip
						}
					}
				}
			}
		}
	}

	return cache;
}

/**
 * Extract the top-level CLI tools used in BashTool calls from message history.
 * Returns a deduplicated set of command names (e.g. 'vercel', 'aws', 'git').
 */
export function extractBashToolsFromMessages(messages: Message[]): Set<string> {
	const tools = new Set<string>();
	for (const message of messages) {
		if (
			message.type === "assistant" &&
			Array.isArray(message.message.content)
		) {
			for (const content of message.message.content) {
				if (content.type === "tool_use" && content.name === BASH_TOOL_NAME) {
					const { input } = content;
					if (
						typeof input !== "object" ||
						input === null ||
						!("command" in input)
					)
						continue;
					const cmd = extractCliName(
						typeof input.command === "string" ? input.command : undefined,
					);
					if (cmd) {
						tools.add(cmd);
					}
				}
			}
		}
	}
	return tools;
}

const STRIPPED_COMMANDS = new Set(["sudo"]);

/**
 * Extract the actual CLI name from a bash command string, skipping
 * env var assignments (e.g. `FOO=bar vercel` → `vercel`) and prefixes
 * in STRIPPED_COMMANDS.
 */
function extractCliName(command: string | undefined): string | undefined {
	if (!command) return undefined;
	const tokens = command.trim().split(/\s+/);
	for (const token of tokens) {
		if (/^[A-Za-z_]\w*=/.test(token)) continue;
		if (STRIPPED_COMMANDS.has(token)) continue;
		return token;
	}
	return undefined;
}

// Marker embedded in the synthetic recovery message so repeated attempts
// can be counted from message history without widening the query-loop State.
export const TOOL_CALL_TEXT_RECOVERY_MARKER = "[tool-call-format-recovery]";

// Tool-call-shaped plain text observed from small local models comes in
// three forms: `Name({"file_path": "..."})` python-call style (only counted
// when Name is a real tool, to avoid flagging ordinary prose),
// `call_<id>{...}` engine-prefixed JSON, and the `<tools>{...}</tools>`
// wrapper format.
export function detectToolCallShapedText(
	text: string,
	knownToolNames: readonly string[],
): boolean {
	if (/\bcall_[0-9a-f]{6,}\s*\{|<tools>\s*\{/.test(text)) return true;
	const callShaped = text.match(/\b([A-Z][A-Za-z_]*)\(\s*\{/g);
	if (!callShaped) return false;
	return callShaped.some((m) =>
		knownToolNames.includes(m.replace(/\(\s*\{$/, "")),
	);
}

// Marker embedded in the synthetic verify-before-report nudge so the single
// allowed attempt can be counted from message history, same pattern as the
// tool-call-format recovery marker above.
export const VERIFY_BEFORE_REPORT_MARKER = "[verify-before-report]";

const FILE_EDIT_TOOL_NAMES = new Set([
	"Edit",
	"Write",
	"MultiEdit",
	"NotebookEdit",
]);

// Commands that plausibly verify a change: test runners, builds, typechecks.
// Matched against the Bash tool command string in tool_use history.
const TEST_COMMAND_PATTERN =
	/(pytest|python3?\s+-m\s+(unittest|pytest)|\bbun\s+(test|run\s+(test|check|build))\b|\bnpm\s+(run\s+)?(test|run\s+build)\b|\bnpx\s+(vitest|jest|tsc)\b|\bcargo\s+(test|build|check)\b|\bgo\s+(test|build|vet)\b|\btsc\b|\bmake\s+(test|check)\b|\bgradle\b|\bmvn\b|\bflutter\s+test\b|\bswift\s+(test|build)\b)/;

/**
 * True when at least one file-editing tool_use happened after the most
 * recent test/build Bash command in the session — i.e. the change the model
 * is about to report as complete was never verified by a command.
 */
export function editsAfterLastTest(messages: readonly unknown[]): boolean {
	let lastEdit = -1;
	let lastTest = -1;
	let seq = 0;
	for (const m of messages) {
		const content = (
			m as { message?: { content?: unknown } } | undefined
		)?.message?.content;
		if (!Array.isArray(content)) continue;
		for (const block of content) {
			if (!block || block.type !== "tool_use") continue;
			seq++;
			if (FILE_EDIT_TOOL_NAMES.has(block.name)) {
				lastEdit = seq;
			} else if (block.name === "Bash") {
				const cmd =
					typeof block.input?.command === "string" ? block.input.command : "";
				if (TEST_COMMAND_PATTERN.test(cmd)) {
					lastTest = seq;
				}
			}
		}
	}
	return lastEdit > lastTest;
}

/**
 * File paths edited after the most recent test/build Bash command — companion
 * to editsAfterLastTest (#543 phase 2). The delivery gate's autotest leg uses
 * these as the changed-files input, so only paths touched since the last
 * green test run are verified. Order follows first-edit order; duplicates are
 * removed. Non-string or missing file_path inputs are ignored.
 */
export function editedFilesAfterLastTest(
	messages: readonly unknown[],
): string[] {
	let lastTest = -1;
	let seq = 0;
	const lastEditSeq = new Map<string, number>();
	for (const m of messages) {
		const content = (
			m as { message?: { content?: unknown } } | undefined
		)?.message?.content;
		if (!Array.isArray(content)) continue;
		for (const block of content) {
			if (!block || block.type !== "tool_use") continue;
			seq++;
			if (block.name === "Bash") {
				const cmd =
					typeof block.input?.command === "string" ? block.input.command : "";
				if (TEST_COMMAND_PATTERN.test(cmd)) {
					lastTest = seq;
				}
			} else if (FILE_EDIT_TOOL_NAMES.has(block.name)) {
				const filePath = block.input?.file_path;
				if (typeof filePath !== "string" || filePath.length === 0) continue;
				// Last edit wins: a file re-edited after the last test run still
				// counts as pending verification.
				lastEditSeq.set(filePath, seq);
			}
		}
	}
	return [...lastEditSeq.entries()]
		.filter(([, editSeq]) => editSeq > lastTest)
		.map(([path]) => path);
}

/**
 * True when the most recent test/build Bash command in the session failed
 * (its tool_result reports a nonzero exit code) — i.e. the model saw the
 * verification fail but may still report the task as complete. The Bash
 * tool prefixes failing results with "Exit code N"; success is either
 * "Exit code 0" or unprefixed.
 */
export function lastTestCommandFailed(messages: readonly unknown[]): boolean {
	const code = lastTestExitCode(messages);
	return code !== null && code !== 0;
}

/**
 * Raw exit code of the most recent test/build Bash command, or null when
 * there is no test command or its result is missing/ambiguous. Companion
 * to lastTestCommandFailed — the efficiency verification record (#509)
 * needs the code itself, not just the boolean.
 */
export function lastTestExitCode(messages: readonly unknown[]): number | null {
	const results = new Map<string, string>();
	let lastTestId: string | null = null;
	for (const m of messages) {
		const content = (
			m as { message?: { content?: unknown } } | undefined
		)?.message?.content;
		if (!Array.isArray(content)) continue;
		for (const block of content) {
			if (!block) continue;
			if (block.type === "tool_use" && block.name === "Bash") {
				const cmd =
					typeof block.input?.command === "string" ? block.input.command : "";
				if (TEST_COMMAND_PATTERN.test(cmd)) lastTestId = block.id;
			} else if (block.type === "tool_result") {
				const raw = block.content;
				const text =
					typeof raw === "string"
						? raw
						: Array.isArray(raw)
							? raw
									.map((p: { type?: string; text?: string }) => (p?.type === "text" ? p.text : ""))
									.join("\n")
							: "";
				results.set(block.tool_use_id, text);
			}
		}
	}
	if (!lastTestId) return null;
	const out = results.get(lastTestId);
	if (out === undefined) return null;
	const exit = out.match(/Exit code (\d+)/);
	return exit !== null ? Number(exit[1]) : 0;
}
