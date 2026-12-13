// P1-6 (#531): unified checkpoint service — public surface.
//
// Per-cwd backend cache (GitCheckpointBackend is stateless per cwd, but the
// cache avoids re-probing isRepo per call within a turn).

import { getCwd } from "../../utils/cwd.js";
import { GitCheckpointBackend } from "./gitBackend.js";
import type { Checkpoint } from "./types.js";

export type { Checkpoint, CheckpointMetadata } from "./types.js";
export { GitCheckpointBackend, MAX_CHECKPOINTS } from "./gitBackend.js";

const backends = new Map<string, GitCheckpointBackend>();

function backend(cwd?: string): GitCheckpointBackend {
	const dir = cwd ?? getCwd();
	let b = backends.get(dir);
	if (!b) {
		b = new GitCheckpointBackend(dir);
		backends.set(dir, b);
	}
	return b;
}

/** Take a checkpoint of the current worktree. Returns the checkpoint id, or
 *  null when cwd is not a git repo (fail-soft no-op). */
export function createCheckpoint(
	label: string,
	turnId?: string,
	cwd?: string,
): Promise<string | null> {
	return backend(cwd).create(label, turnId);
}

/** List checkpoints for the cwd, newest first. */
export function listCheckpoints(cwd?: string): Promise<Checkpoint[]> {
	return backend(cwd).list();
}

/** Restore index + worktree to a checkpoint. */
export function restoreCheckpoint(
	id: string,
	cwd?: string,
): Promise<boolean> {
	return backend(cwd).restore(id);
}

/** Delete a checkpoint ref. */
export function deleteCheckpoint(id: string, cwd?: string): Promise<boolean> {
	return backend(cwd).delete(id);
}

/** Test-only: clear the per-cwd backend cache. */
export function _resetCheckpointBackendsForTesting(): void {
	backends.clear();
}
