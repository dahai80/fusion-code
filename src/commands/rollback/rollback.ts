import {
	listCheckpoints,
	restoreCheckpoint,
} from "../../services/checkpoint/index.js";
import type {
	LocalJSXCommandCall,
	LocalJSXCommandOnDone,
} from "../../types/command.js";
import { logForDebugging } from "../../utils/debug.js";

export const call: LocalJSXCommandCall = async (
	onDone: LocalJSXCommandOnDone,
	_context,
	args: string,
) => {
	const checkpoints = await listCheckpoints();
	if (checkpoints.length === 0) {
		onDone(
			"No checkpoints available. Checkpoints are taken automatically at the start of each turn (git repos only).",
		);
		return null;
	}

	const trimmed = args.trim();
	const target = trimmed || checkpoints[0]?.id;
	if (trimmed) {
		const exists = checkpoints.some((c) => c.id === trimmed);
		if (!exists) {
			onDone(
				`No checkpoint found for "${trimmed}". Available (newest first): ${checkpoints
					.slice(0, 5)
					.map((c) => `${c.id.slice(0, 10)} (${c.label})`)
					.join(", ")}${checkpoints.length > 5 ? " …" : ""}`,
			);
			return null;
		}
	} else if (!target) {
		onDone("No checkpoints available.");
		return null;
	}

	const label = checkpoints.find((c) => c.id === target)?.label ?? target;
	logForDebugging(`/rollback: restoring checkpoint ${target} (${label})`);
	const ok = await restoreCheckpoint(target as string);
	if (ok) {
		onDone(
			`Working tree restored to checkpoint "${label}". Run \`git status\` to inspect.`,
		);
	} else {
		onDone(
			`Restore failed for checkpoint "${label}". Check logs (FUSION_CODE_DEBUG=1).`,
		);
	}
	return null;
};
