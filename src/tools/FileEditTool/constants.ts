// In its own file to avoid circular dependencies
export const FILE_EDIT_TOOL_NAME = "Edit";

// Permission pattern for granting session-level access to the project's .fusion-code/ folder
export const CLAUDE_FOLDER_PERMISSION_PATTERN = "/.fusion-code/**";

// Permission pattern for granting session-level access to the global ~/.fusion-code/ folder
export const GLOBAL_CLAUDE_FOLDER_PERMISSION_PATTERN = "~/.fusion-code/**";

export const FILE_UNEXPECTEDLY_MODIFIED_ERROR =
	"File has been unexpectedly modified. Read it again before attempting to write it.";
