// P1-6 (#531): unified checkpoint service — git backend unit tests.
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { promisify } from "node:util";
import {
	_resetCheckpointBackendsForTesting,
	createCheckpoint,
	listCheckpoints,
	restoreCheckpoint,
} from "../../../services/checkpoint/index.js";

const execAsync = promisify(execFile);

function git(cwd: string, ...args: string[]): Promise<string> {
	return execAsync("git", args, { cwd }).then((r) => r.stdout);
}

describe("checkpoint service (P1-6)", () => {
	let repo: string;
	let nonRepo: string;

	beforeEach(async () => {
		_resetCheckpointBackendsForTesting();
		repo = mkdtempSync(join(tmpdir(), "ckpt-repo-"));
		nonRepo = mkdtempSync(join(tmpdir(), "ckpt-nonrepo-"));
		// Local identity so commit-tree works without user-level git config.
		await git(repo, "init", "-q");
		await git(repo, "config", "user.email", "test@fusion.local");
		await git(repo, "config", "user.name", "Fusion Test");
	});

	afterEach(() => {
		_resetCheckpointBackendsForTesting();
		try {
			rmSync(repo, { recursive: true, force: true });
			rmSync(nonRepo, { recursive: true, force: true });
		} catch {
			// tmp cleanup best-effort
		}
	});

	test("non-git cwd: create/list/restore are safe no-ops", async () => {
		expect(await createCheckpoint("t", undefined, nonRepo)).toBeNull();
		expect(await listCheckpoints(nonRepo)).toEqual([]);
		expect(await restoreCheckpoint("whatever", nonRepo)).toBe(false);
	});

	test("create -> list -> modify -> restore round-trip", async () => {
		writeFileSync(join(repo, "a.txt"), "v1");
		const id = await createCheckpoint("before-edit", undefined, repo);
		expect(id).not.toBeNull();

		const list = await listCheckpoints(repo);
		expect(list).toHaveLength(1);
		expect(list[0]?.label).toBe("before-edit");

		// mutate: edit tracked file, add new file
		writeFileSync(join(repo, "a.txt"), "v2");
		writeFileSync(join(repo, "b.txt"), "new file");

		const ok = await restoreCheckpoint(id as string, repo);
		expect(ok).toBe(true);
		const restored = await Bun.file(join(repo, "a.txt")).text();
		expect(restored).toBe("v1");
	});

	test("restore removes files that were staged after the snapshot", async () => {
		const id = await createCheckpoint("clean", undefined, repo);
		writeFileSync(join(repo, "later.txt"), "added after");
		// stage it so read-tree --reset -u removes it on restore
		await git(repo, "add", "-A");
		await restoreCheckpoint(id as string, repo);
		expect(require("node:fs").existsSync(join(repo, "later.txt"))).toBe(false);
	});

	// 23 sequential git snapshots are inherently slow under full-suite load —
	// 30s proved marginal on loaded machines (30.3s observed); give it headroom.
	test(
		"ring: keeps only the newest MAX_CHECKPOINTS refs",
		async () => {
		const { MAX_CHECKPOINTS } = await import(
			"../../../services/checkpoint/index.js"
		);
		for (let i = 0; i < MAX_CHECKPOINTS + 3; i++) {
			writeFileSync(join(repo, `f${i}.txt`), String(i));
			await createCheckpoint(`cp-${i}`, undefined, repo);
		}
			const list = await listCheckpoints(repo);
			expect(list.length).toBe(MAX_CHECKPOINTS);
		},
		60_000,
	);

	test("metadata carries turnId and label", async () => {
		const id = await createCheckpoint("turn-label", "turn-123", repo);
		const list = await listCheckpoints(repo);
		const cp = list.find((c) => c.id === id);
		expect(cp?.metadata.turnId).toBe("turn-123");
		expect(cp?.metadata.label).toBe("turn-label");
		expect(cp?.time).toBeGreaterThan(0);
	});
});
