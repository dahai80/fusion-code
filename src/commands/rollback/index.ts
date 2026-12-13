import type { Command } from "../../commands.js";

const rollback = {
	description:
		"Restore the working tree to an automatic turn checkpoint (in-process git snapshot, taken at the start of every turn in git repos). Use /rollback to restore the latest checkpoint, or /rollback <id> for a specific one.",
	name: "rollback",
	aliases: ["rb"],
	argumentHint: "[checkpointId]",
	type: "local-jsx",
	load: () => import("./rollback.js"),
} satisfies Command;

export default rollback;
