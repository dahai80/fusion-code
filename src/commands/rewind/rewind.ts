import {
	checkUndoAvailability,
	computeUndoSlice,
} from "../../services/undo/undoEngine.js";
import { listCheckpoints, restoreCheckpoint } from "../../services/checkpoint/index.js";
import type { ToolUseContext } from "../../Tool.js";
import type {
	LocalJSXCommandCall,
	LocalJSXCommandOnDone,
} from "../../types/command.js";
import type { Message } from "../../types/message.js";
import { logForDebugging } from "../../utils/debug.js";

export const call: LocalJSXCommandCall = async (
	onDone: LocalJSXCommandOnDone,
	context: ToolUseContext & {
		setMessages: (updater: (prev: Message[]) => Message[]) => void;
	},
	args: string,
) => {
	const trimmed = args.trim();
	const count = parseInt(trimmed, 10);

	if (Number.isNaN(count) || count <= 0) {
		onDone("Usage: /undo <N> — Undo N turns. Example: /undo 2");
		return null;
	}

	// Use setMessages to read current messages and compute undo
	let currentMessages: Message[] = [];
	context.setMessages((prev: Message[]) => {
		currentMessages = prev;
		return prev;
	});

	const availability = checkUndoAvailability(currentMessages);
	if (!availability.canUndo) {
		onDone(
			"Nothing to undo. No anchor points found after the last compaction boundary.",
		);
		return null;
	}

	if (availability.compactionBoundary !== null) {
		const slice = computeUndoSlice(currentMessages, count);
		if (slice && slice.removeFrom <= availability.compactionBoundary) {
			onDone(
				"Cannot undo past compaction boundary. The conversation was compacted and earlier history is no longer available.",
			);
			return null;
		}
	}

	const slice = computeUndoSlice(currentMessages, count);
	if (!slice) {
		onDone(
			`Cannot undo ${count} turn(s). Only ${availability.anchorCount} anchor(s) available.`,
		);
		return null;
	}

	// Apply the undo by truncating messages
	context.setMessages((prev: Message[]) => prev.slice(0, slice.removeFrom));
	logForDebugging(
		`[undo] Rewound ${count} turn(s), removed from index ${slice.removeFrom}`,
	);

	// P1-6 PR2 (#531): restore the working tree to the checkpoint taken at
	// the start of the anchor turn. Matching is by time: the checkpoint for a
	// turn is created just before its user message is recorded, so the newest
	// checkpoint at-or-before the anchor timestamp (+3s tolerance for clock
	// ordering inside submit) is the pre-turn state.
	let fileNote = "";
	try {
		const checkpoints = await listCheckpoints();
		const target = [...checkpoints]
			.reverse()
			.find((c) => c.time <= slice.anchor.timestamp + 3_000);
		if (target && (await restoreCheckpoint(target.id))) {
			fileNote = ` Working tree restored to checkpoint "${target.label}". Run \`git status\` to inspect.`;
		} else {
			fileNote =
				" (No matching file checkpoint — conversation only. Use /rollback to list checkpoints.)";
		}
	} catch (e) {
		logForDebugging(
			`[undo] checkpoint restore failed (fail-soft): ${(e as Error).message}`,
		);
		fileNote = " (File checkpoint restore failed — conversation rewound only.)";
	}

	onDone(
		`Rewound ${count} turn(s). Removed everything after: "${slice.anchor.text.slice(0, 60)}..."${fileNote}`,
	);
	return null;
};
