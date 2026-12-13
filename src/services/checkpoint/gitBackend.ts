// P1-6 (#531): unified checkpoint service — in-process git backend.
//
// Replaces the backend split of the three parallel snapshot mechanisms:
//   - executor turnSnapshot (default-off, needs the executor subprocess)
//   - /rewind (conversation-only, no file state)
//   - web/ checkpoints (separate implementation)
// This backend is in-process (no subprocess dependency) and default-on, so
// checkpoints work out of the box in every git repo.
//
// Mechanism: per snapshot, stage the worktree (`git add -A`), write a tree,
// create an ephemeral commit and pin it under refs/fusion-checkpoints/<id>.
// Nothing touches HEAD or any user-visible ref. Restore does
// `git read-tree --reset -u <commit>` — index + worktree reset to the
// snapshot (files added after the snapshot and staged/tracked are removed;
// never-staged untracked files are left alone, same semantics as git stash).
//
// Non-git cwd: every call is a safe no-op returning null/[] (same safety
// semantics the executor snapshot used).

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { logForDebugging } from "../../utils/debug.js";
import type { Checkpoint, CheckpointMetadata } from "./types.js";

const execFileAsync = promisify(execFile);

const REF_PREFIX = "refs/fusion-checkpoints/";
export const MAX_CHECKPOINTS = 20;

export class GitCheckpointBackend {
	constructor(private readonly cwd: string) {}

	private async git(...args: string[]): Promise<string> {
		const { stdout } = await execFileAsync("git", args, {
			cwd: this.cwd,
			maxBuffer: 16 * 1024 * 1024,
		});
		return stdout;
	}

	async isRepo(): Promise<boolean> {
		try {
			await this.git("rev-parse", "--is-inside-work-tree");
			return true;
		} catch {
			return false;
		}
	}

	/** Create a checkpoint. Returns the checkpoint id, or null when cwd is
	 *  not a git repo / git failed (fail-soft, never throws). */
	async create(label: string, turnId?: string): Promise<string | null> {
		try {
			if (!(await this.isRepo())) return null;
			// Stage everything so untracked files are captured in the tree.
			await this.git("add", "-A", "--", ".");
			const tree = (await this.git("write-tree")).trim();
			if (!tree) return null;
			const metadata: CheckpointMetadata = {
				label,
				time: Date.now(),
				...(turnId ? { turnId } : {}),
				v: 1,
			};
			// Ephemeral commit; parent = current HEAD when it exists.
			const head = await this.git(
				"rev-parse",
				"--verify",
				"HEAD",
			).then((h) => h.trim()).catch(() => null);
			// Two -m args: git joins them with a blank line, so %b (body) yields
			// exactly the metadata JSON for list() to parse.
			const commitArgs = [
				"commit-tree",
				tree,
				"-m",
				`fusion-checkpoint: ${label}`,
				"-m",
				JSON.stringify(metadata),
			];
			if (head) commitArgs.push("-p", head);
			const commit = (await this.git(...commitArgs)).trim();
			const id = `${Date.now().toString(36)}-${commit.slice(0, 8)}`;
			await this.git("update-ref", `${REF_PREFIX}${id}`, commit);
			await this.gc();
			logForDebugging(
				`[checkpoint] created ${id} (label=${label}) in ${this.cwd}`,
			);
			return id;
		} catch (e) {
			logForDebugging(
				`[checkpoint] create failed (fail-soft): ${(e as Error).message}`,
			);
			return null;
		}
	}

	/** List checkpoints, newest first. */
	async list(): Promise<Checkpoint[]> {
		try {
			if (!(await this.isRepo())) return [];
			// Two-step (for-each-ref has no NUL record separator): list refs, then
			// read each ref's commit body for the metadata JSON. Refs are capped
			// at MAX_CHECKPOINTS by gc() so the per-ref calls stay bounded.
			const refs = (
				await this.git(
					"for-each-ref",
					"--format=%(refname)",
					"--sort=-creatordate",
					`${REF_PREFIX}*`,
				)
			)
				.split("\n")
				.map((r) => r.trim())
				.filter(Boolean);
			const checkpoints: Checkpoint[] = [];
			for (const ref of refs) {
				const id = ref.slice(REF_PREFIX.length);
				if (!id) continue;
				let metadata: CheckpointMetadata = { label: id, time: 0, v: 1 };
				try {
					// %b = body (everything after the subject line) = our JSON blob.
					const body = await this.git("show", "-s", "--format=%b", ref);
					const jsonStart = body.indexOf("{");
					if (jsonStart !== -1) {
						metadata = JSON.parse(
							body.slice(jsonStart).trim(),
						) as CheckpointMetadata;
					}
				} catch {
					// keep defaults
				}
				checkpoints.push({
					id,
					label: metadata.label ?? id,
					time: metadata.time ?? 0,
					cwd: this.cwd,
					metadata,
				});
			}
			return checkpoints;
		} catch (e) {
			logForDebugging(
				`[checkpoint] list failed (fail-soft): ${(e as Error).message}`,
			);
			return [];
		}
	}

	/** Restore index + worktree to the checkpoint. Returns false on failure. */
	async restore(id: string): Promise<boolean> {
		try {
			if (!(await this.isRepo())) return false;
			const ref = `${REF_PREFIX}${id}`;
			// Verify the ref exists before mutating anything.
			await this.git("rev-parse", "--verify", ref);
			await this.git("read-tree", "--reset", "-u", ref);
			logForDebugging(`[checkpoint] restored ${id} in ${this.cwd}`);
			return true;
		} catch (e) {
			logForDebugging(
				`[checkpoint] restore failed (fail-soft): ${(e as Error).message}`,
			);
			return false;
		}
	}

	/** Delete one checkpoint ref. */
	async delete(id: string): Promise<boolean> {
		try {
			await this.git("update-ref", "-d", `${REF_PREFIX}${id}`);
			return true;
		} catch (e) {
			logForDebugging(
				`[checkpoint] delete failed (fail-soft): ${(e as Error).message}`,
			);
			return false;
		}
	}

	/** Bound on-disk refs: keep only the newest MAX_CHECKPOINTS. */
	private async gc(): Promise<void> {
		try {
			const all = await this.list();
			for (const cp of all.slice(MAX_CHECKPOINTS)) {
				await this.git("update-ref", "-d", `${REF_PREFIX}${cp.id}`);
			}
		} catch {
			// gc is best-effort
		}
	}
}
