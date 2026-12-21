import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	appendFileSync,
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	readSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// Evolution plan P2.1: detach-from-terminal background sessions.
//   fusion-code task start <prompt>   — daemonized headless session in its own
//                                       worktree (<configDir>/worktrees/<id>),
//                                       own log, survives terminal exit
//   fusion-code task list             — status from a fresh shell
//   fusion-code task logs <id>        — print the task log
//   fusion-code task attach <id>      — follow the log until the task ends
//   fusion-code task cancel <id>      — kill the task, remove the worktree
// Completion: commit the worktree, push the branch, open a PR via gh
// (FUSION_CODE_TASK_GH_BIN override mirrors the web server), and write a
// structured result summary (turns, tokens, cost, files, PR URL) into the
// task record. No new outbound network — tasks run against the already
// configured FUSION_BASE_URL.

type TaskStatus = "running" | "completed" | "failed" | "cancelled";

type TaskRecord = {
	id: string;
	prompt: string;
	cwd: string;
	worktree: string;
	branch: string;
	pid: number | null;
	status: TaskStatus;
	startedAt: string;
	finishedAt: string | null;
	result: TaskResult | null;
	// Present only for remote-dispatched tasks (#531 P2-3): the task ran on a
	// remote host over ssh; logs stream to the local task log file.
	remote?: { host: string; cwd: string };
};

type TaskResult = {
	turns: number | null;
	tokens: number | null;
	costUsd: number | null;
	isError: boolean;
	resultText: string;
	files: string[];
	prUrl: string | null;
	error: string | null;
};

// Resolved lazily (not at import time) so FUSION_CODE_CONFIG_DIR set inside
// a test or subprocess is honored.
function tasksDir(): string {
	return join(getConfigDir(), "tasks");
}

function worktreesDir(): string {
	return join(getConfigDir(), "worktrees");
}

function getConfigDir(): string {
	return process.env.FUSION_CODE_CONFIG_DIR ?? join(homedir(), ".fusion-code");
}

function logInfo(message: string): void {
	console.log(`[task] ${message}`);
}

function logError(message: string): void {
	console.error(`[task] ${message}`);
}

function git(cwd: string, args: string[]): { ok: boolean; out: string } {
	const proc = spawnSync("git", args, { cwd, encoding: "utf8" });
	return { ok: proc.status === 0, out: `${proc.stdout ?? ""}${proc.stderr ?? ""}` };
}

function ghBin(): string {
	return process.env.FUSION_CODE_TASK_GH_BIN ?? "gh";
}

// Binary resolution: running from source (bun run cli.tsx) re-execs through
// bun; a compiled binary re-execs itself. Tests can inject a stub via
// FUSION_CODE_TASK_FUSION_BIN (single argv[0], receives remaining args).
function fusionCommand(extra: string[]): string[] {
	const stub = process.env.FUSION_CODE_TASK_FUSION_BIN;
	if (stub) return [stub, ...extra];
	const script = process.argv[1] ?? "";
	if (script.endsWith(".tsx") || script.endsWith(".ts")) {
		return [process.execPath, "run", script, ...extra];
	}
	return [process.execPath, ...extra];
}

function isProcessAlive(pid: number | null): boolean {
	if (!pid) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function recordPath(id: string): string {
	return join(tasksDir(), `${id}.json`);
}

function logPath(id: string): string {
	return join(tasksDir(), `${id}.log`);
}

function readRecord(id: string): TaskRecord | null {
	try {
		return JSON.parse(readFileSync(recordPath(id), "utf8")) as TaskRecord;
	} catch {
		return null;
	}
}

function writeRecord(record: TaskRecord): void {
	writeFileSync(recordPath(record.id), JSON.stringify(record, null, 4));
}

function listRecordIds(): string[] {
	if (!existsSync(tasksDir())) return [];
	return readdirSync(tasksDir())
		.filter((f) => f.endsWith(".json"))
		.map((f) => f.slice(0, -5));
}

// ── start ────────────────────────────────────────────────────────────────

export function parseTaskStartArgs(args: string[]): {
	remote?: string;
	cd?: string;
	prompt: string;
} {
	const remote: string[] = [];
	const cd: string[] = [];
	const rest: string[] = [];
	for (let i = 0; i < args.length; i++) {
		if (args[i] === "--remote" && args[i + 1]) {
			remote.push(args[++i]);
		} else if (args[i] === "--cd" && args[i + 1]) {
			cd.push(args[++i]);
		} else {
			rest.push(args[i]);
		}
	}
	return {
		remote: remote[0],
		cd: cd[0],
		prompt: rest.join(" ").trim(),
	};
}

function sshBin(): string {
	return process.env.FUSION_CODE_TASK_SSH_BIN ?? "ssh";
}

function remoteFusionBin(): string {
	return process.env.FUSION_CODE_TASK_REMOTE_BIN ?? "fusion-code";
}

function quoteRemoteShell(value: string): string {
	return `'${value.replaceAll("'", `'"'"'`)}'`;
}

// Parse a remote task log for the result event + exit marker written by the
// ssh command (parseRemoteResultFromLog). Used to finalize the local record
// once the ssh process dies — the remote side has no local worker process.
export function parseRemoteResultFromLog(logText: string): {
	exitCode: number | null;
	result: TaskResult | null;
} {
	let resultEvent: Record<string, unknown> | null = null;
	let exitCode: number | null = null;
	for (const line of logText.split("\n")) {
		const marker = line.trim().match(/^__FUSION_TASK_EXIT:(\d+)__$/);
		if (marker) {
			exitCode = Number(marker[1]);
			continue;
		}
		if (!line.trim().startsWith("{")) continue;
		try {
			const parsed = JSON.parse(line) as Record<string, unknown>;
			if (parsed.type === "result") resultEvent = parsed;
		} catch {
			// non-JSON noise in the stream — skip
		}
	}
	if (exitCode === null && resultEvent === null) {
		return { exitCode: null, result: null };
	}
	const usage = (resultEvent?.usage ?? {}) as Record<string, number>;
	const totalTokens =
		(typeof usage.input_tokens === "number" ? usage.input_tokens : 0) +
		(typeof usage.output_tokens === "number" ? usage.output_tokens : 0);
	const isError = exitCode !== 0 || resultEvent === null ||
		resultEvent.is_error === true;
	return {
		exitCode,
		result: {
			turns:
				typeof resultEvent?.num_turns === "number" ? resultEvent.num_turns : null,
			tokens: totalTokens > 0 ? totalTokens : null,
			costUsd:
				typeof resultEvent?.total_cost_usd === "number"
					? resultEvent.total_cost_usd
					: null,
			isError,
			resultText:
				typeof resultEvent?.result === "string" ? resultEvent.result : "",
			files: [],
			prUrl: null,
			error: isError
				? `remote run exited ${exitCode}${resultEvent ? " with is_error" : " without a result event"}`
				: null,
		},
	};
}

// Finalize a remote task whose ssh process has died: parse the streamed log,
// write the structured result, and transition running → completed/failed.
function reconcileRemoteTask(record: TaskRecord): void {
	if (!record.remote || record.status !== "running") return;
	if (isProcessAlive(record.pid)) return;
	const file = logPath(record.id);
	const logText = existsSync(file) ? readFileSync(file, "utf8") : "";
	const { result } = parseRemoteResultFromLog(logText);
	record.status = result && !result.isError ? "completed" : "failed";
	record.result = result ?? {
		turns: null,
		tokens: null,
		costUsd: null,
		isError: true,
		resultText: "",
		files: [],
		prUrl: null,
		error: "remote task ended without a result event or exit marker",
	};
	record.finishedAt = new Date().toISOString();
	writeRecord(record);
	logInfo(`task ${record.id} ${record.status} (remote ${record.remote.host})`);
}

function cmdStartRemote(
	id: string,
	prompt: string,
	host: string,
	remoteCwd: string,
): number {
	mkdirSync(tasksDir(), { recursive: true });
	const record: TaskRecord = {
		id,
		prompt,
		cwd: remoteCwd,
		worktree: "",
		branch: "",
		pid: null,
		status: "running",
		startedAt: new Date().toISOString(),
		finishedAt: null,
		result: null,
		remote: { host, cwd: remoteCwd },
	};
	writeRecord(record);
	// Remote dispatch: ssh runs the headless fusion-code binary on the host;
	// the stream lands in the local task log and the ssh process death marks
	// completion (reconcileRemoteTask parses the result event + exit marker).
	const remoteCmd = [
		`cd ${quoteRemoteShell(remoteCwd)}`,
		`${quoteRemoteShell(remoteFusionBin())} -p ${quoteRemoteShell(prompt)} --output-format stream-json --verbose`,
		"echo __FUSION_TASK_EXIT:$?__",
	].join(" && ");
	const logFd = openSync(logPath(id), "a");
	const child = spawn(sshBin(), [host, remoteCmd], {
		detached: true,
		stdio: ["ignore", logFd, logFd],
	});
	child.unref();
	record.pid = child.pid;
	writeRecord(record);
	logInfo(`task ${id} started on ${host}:${remoteCwd} (pid ${child.pid})`);
	logInfo(`log:      fusion-code task logs ${id}`);
	logInfo(`attach:   fusion-code task attach ${id}`);
	return 0;
}

function cmdStart(promptParts: string[]): number {
	const parsed = parseTaskStartArgs(promptParts);
	const prompt = parsed.prompt;
	if (!prompt) {
		logError("usage: fusion-code task start [--remote <host>] [--cd <dir>] <prompt>");
		return 1;
	}
	if (parsed.remote) {
		const id = randomUUID().slice(0, 8);
		return cmdStartRemote(id, prompt, parsed.remote, parsed.cd ?? ".");
	}
	const cwd = process.cwd();
	if (!git(cwd, ["rev-parse", "--git-dir"]).ok) {
		logError(`not a git repository: ${cwd}`);
		return 1;
	}
	const id = randomUUID().slice(0, 8);
	const worktree = join(worktreesDir(), id);
	const branch = `fusion-task/${id}`;
	mkdirSync(worktreesDir(), { recursive: true });
	mkdirSync(tasksDir(), { recursive: true });
	const add = git(cwd, ["worktree", "add", worktree, "-b", branch]);
	if (!add.ok) {
		logError(`worktree add failed: ${add.out.trim()}`);
		return 1;
	}
	const record: TaskRecord = {
		id,
		prompt,
		cwd,
		worktree,
		branch,
		pid: null,
		status: "running",
		startedAt: new Date().toISOString(),
		finishedAt: null,
		result: null,
	};
	writeRecord(record);
	// Detached worker: own process group, log file as stdout/stderr, survives
	// terminal exit. The worker re-execs fusion-code in worker mode.
	const logFd = openSync(logPath(id), "a");
	const workerCmd = workerSpawnArgs(id);
	const workerBin = workerCmd[0] ?? "";
	const child = spawn(workerBin, workerCmd.slice(1), {
		detached: true,
		stdio: ["ignore", logFd, logFd],
	});
	child.unref();
	record.pid = child.pid;
	writeRecord(record);
	logInfo(`task ${id} started (pid ${child.pid})`);
	logInfo(`worktree: ${worktree}`);
	logInfo(`branch:   ${branch}`);
	logInfo(`log:      fusion-code task logs ${id}`);
	return 0;
}

function workerSpawnArgs(id: string): string[] {
	const stub = process.env.FUSION_CODE_TASK_FUSION_BIN;
	if (stub) return [stub, "task", "--worker", id];
	const script = process.argv[1] ?? "";
	if (script.endsWith(".tsx") || script.endsWith(".ts")) {
		return [process.execPath, "run", script, "task", "--worker", id];
	}
	return [process.execPath, "task", "--worker", id];
}

// ── worker (hidden) ──────────────────────────────────────────────────────

async function runWorker(id: string): Promise<number> {
	const record = readRecord(id);
	if (!record) {
		logError(`worker: task record ${id} not found`);
		return 1;
	}
	let result: TaskResult;
	try {
		result = await runHeadlessQuery(record);
	} catch (error) {
		result = {
			turns: null,
			tokens: null,
			costUsd: null,
			isError: true,
			resultText: "",
			files: [],
			prUrl: null,
			error: error instanceof Error ? error.message : String(error),
		};
	}
	// PR hand-back: only when the query produced changes.
	if (!result.isError && result.files.length > 0) {
		result.prUrl = createTaskPullRequest(record, result);
	}
	record.status = result.isError && !result.prUrl ? "failed" : "completed";
	if (result.isError && !result.files.length && !result.prUrl) {
		record.status = "failed";
	}
	record.finishedAt = new Date().toISOString();
	record.result = result;
	writeRecord(record);
	logInfo(
		`task ${id} ${record.status}${result.prUrl ? `: ${result.prUrl}` : ""}`,
	);
	return 0;
}

async function runHeadlessQuery(record: TaskRecord): Promise<TaskResult> {
	const proc = Bun.spawn(fusionCommand([
		"-p",
		record.prompt,
		"--output-format",
		"stream-json",
		"--verbose",
	]), {
		cwd: record.worktree,
		stdout: "pipe",
		stderr: "pipe",
		env: { ...process.env, FUSION_CODE_TASK_FUSION_BIN: "" },
	});
	const [exitCode, stdout] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
	]);
	// Keep the stream transcript in the log for debugging.
	appendFileSync(logPath(record.id), stdout);
	let resultEvent: Record<string, unknown> | null = null;
	for (const line of stdout.split("\n")) {
		if (!line.trim().startsWith("{")) continue;
		try {
			const parsed = JSON.parse(line) as Record<string, unknown>;
			if (parsed.type === "result") resultEvent = parsed;
		} catch {
			// non-JSON noise in the stream — skip
		}
	}
	const usage = (resultEvent?.usage ?? {}) as Record<string, number>;
	const totalTokens =
		(typeof usage.input_tokens === "number" ? usage.input_tokens : 0) +
		(typeof usage.output_tokens === "number" ? usage.output_tokens : 0);
	const files = git(record.worktree, ["status", "--porcelain"]);
	const isError = exitCode !== 0 || resultEvent === null ||
		resultEvent.is_error === true;
	return {
		turns:
			typeof resultEvent?.num_turns === "number" ? resultEvent.num_turns : null,
		tokens: totalTokens > 0 ? totalTokens : null,
		costUsd:
			typeof resultEvent?.total_cost_usd === "number"
				? resultEvent.total_cost_usd
				: null,
		isError,
		resultText:
			typeof resultEvent?.result === "string" ? resultEvent.result : "",
		files: files.ok
			? files.out.split("\n").map((l) => l.trim()).filter(Boolean)
			: [],
		prUrl: null,
		error: isError
			? `headless run exited ${exitCode}${resultEvent ? " with is_error" : " without a result event"}`
			: null,
	};
}

// Commit + push + gh pr create (same semantics as web/server/gitRepo.ts
// createPullRequest — web is a separate package, src cannot import it).
function createTaskPullRequest(
	record: TaskRecord,
	result: TaskResult,
): string | null {
	const wt = record.worktree;
	const add = git(wt, ["add", "-A"]);
	if (!add.ok) {
		result.error = `git add failed: ${add.out.trim()}`;
		return null;
	}
	const staged = git(wt, ["diff", "--cached", "--quiet"]);
	if (staged.ok) {
		// Nothing to commit — not a failure, just no PR.
		return null;
	}
	const title = `task: ${record.prompt.slice(0, 60)}`;
	const body = [
		`Background task ${record.id} (fusion-code task start).`,
		"",
		"Structured result summary:",
		`- turns: ${result.turns ?? "n/a"}`,
		`- tokens: ${result.tokens ?? "n/a"}`,
		`- cost: ${result.costUsd ?? "n/a"}`,
		`- files: ${result.files.length}`,
		"",
		"🤖 Generated with [Fusion Code](https://github.com/dahai80/fusion-code)",
	].join("\n");
	const commit = git(wt, ["commit", "-m", title]);
	if (!commit.ok) {
		result.error = `git commit failed: ${commit.out.trim()}`;
		return null;
	}
	const push = git(wt, ["push", "-u", "origin", record.branch]);
	if (!push.ok) {
		result.error = `git push failed: ${push.out.trim()}`;
		return null;
	}
	const proc = spawnSync(
		ghBin(),
		["pr", "create", "--title", title, "--body", body],
		{ cwd: wt, encoding: "utf8" },
	);
	const url = `${proc.stdout ?? ""}`.trim().split("\n").pop() ?? "";
	if (proc.status !== 0 || !url.startsWith("http")) {
		result.error = `gh pr create failed: ${`${proc.stderr ?? ""}`.trim().slice(0, 400)}`;
		return null;
	}
	return url;
}

// ── list / logs / attach / cancel ────────────────────────────────────────

function cmdList(): number {
	const ids = listRecordIds().sort();
	if (ids.length === 0) {
		logInfo("no tasks");
		return 0;
	}
	for (const id of ids) {
		const record = readRecord(id);
		if (!record) continue;
		// Remote tasks have no local worker to write the final record — the
		// ssh process death is the completion signal; parse the streamed log.
		reconcileRemoteTask(record);
		let status: string = record.status;
		if (status === "running" && !isProcessAlive(record.pid)) {
			status = "lost";
		}
		const pr = record.result?.prUrl ?? "-";
		const prompt = record.prompt.length > 50
			? `${record.prompt.slice(0, 50)}…`
			: record.prompt;
		logInfo(
			`${record.id}  ${status.padEnd(10)}  pr=${pr}  ${prompt}`,
		);
	}
	return 0;
}

function cmdLogs(id: string): number {
	const file = logPath(id);
	if (!existsSync(file)) {
		logError(`no log for task ${id}`);
		return 1;
	}
	process.stdout.write(readFileSync(file, "utf8"));
	return 0;
}

async function cmdAttach(id: string): Promise<number> {
	const file = logPath(id);
	if (!existsSync(file)) {
		logError(`no log for task ${id}`);
		return 1;
	}
	let offset = 0;
	for (;;) {
		const record = readRecord(id);
		if (!record) {
			logError(`task ${id} not found`);
			return 1;
		}
		reconcileRemoteTask(record);
		const size = existsSync(file) ? readFileSync(file).byteLength : 0;
		if (size > offset) {
			const buf = Buffer.alloc(size - offset);
			const fd = openSync(file, "r");
			readSync(fd, buf, 0, size - offset, offset);
			closeSync(fd);
			process.stdout.write(buf);
			offset = size;
		}
		if (record.status !== "running") {
			logInfo(`task ${id} ${record.status}`);
			return 0;
		}
		await Bun.sleep(500);
	}
}

function cmdCancel(id: string): number {
	const record = readRecord(id);
	if (!record) {
		logError(`task ${id} not found`);
		return 1;
	}
	if (record.status === "running") {
		const pid = record.pid;
		if (pid !== undefined && isProcessAlive(pid)) {
			try {
				process.kill(pid, "SIGTERM");
			} catch {
				// already gone
			}
		}
	} else {
		logInfo(`task ${id} already ${record.status}`);
	}
	// Clean worktree removal + branch delete (local tasks only — remote tasks
	// have no local worktree; the remote process dies with the ssh session).
	if (record.worktree) {
		const remove = git(record.cwd, ["worktree", "remove", "--force", record.worktree]);
		if (!remove.ok) {
			rmSync(record.worktree, { recursive: true, force: true });
		}
		git(record.cwd, ["branch", "-D", record.branch]);
	}
	record.status = "cancelled";
	record.finishedAt = new Date().toISOString();
	writeRecord(record);
	logInfo(`task ${id} cancelled (worktree removed)`);
	return 0;
}

// ── entry ────────────────────────────────────────────────────────────────

export async function taskMain(args: string[]): Promise<void> {
	const sub = args[0];
	if (sub === "--worker" && args[1]) {
		process.exitCode = await runWorker(args[1]);
		return;
	}
	if (sub === "start") {
		process.exitCode = cmdStart(args.slice(1));
		return;
	}
	if (sub === "list") {
		process.exitCode = cmdList();
		return;
	}
	if (sub === "logs" && args[1]) {
		process.exitCode = cmdLogs(args[1]);
		return;
	}
	if (sub === "attach" && args[1]) {
		process.exitCode = await cmdAttach(args[1]);
		return;
	}
	if (sub === "cancel" && args[1]) {
		process.exitCode = cmdCancel(args[1]);
		return;
	}
	logError(
		"usage: fusion-code task start [--remote <host>] [--cd <dir>] <prompt> | list | logs <id> | attach <id> | cancel <id>",
	);
	process.exitCode = 1;
}
