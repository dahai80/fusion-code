import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("parseTaskStartArgs", () => {
	test("extracts --remote and --cd flags, leaves the prompt", async () => {
		const { parseTaskStartArgs } = await import("../../cli/handlers/task.js");
		const parsed = parseTaskStartArgs([
			"--remote",
			"kong@192.168.43.24",
			"--cd",
			"/home/kong/repo",
			"fix",
			"the",
			"bug",
		]);
		expect(parsed.remote).toBe("kong@192.168.43.24");
		expect(parsed.cd).toBe("/home/kong/repo");
		expect(parsed.prompt).toBe("fix the bug");
	});

	test("no flags — everything is the prompt", async () => {
		const { parseTaskStartArgs } = await import("../../cli/handlers/task.js");
		const parsed = parseTaskStartArgs(["run", "tests"]);
		expect(parsed.remote).toBeUndefined();
		expect(parsed.cd).toBeUndefined();
		expect(parsed.prompt).toBe("run tests");
	});
});

describe("parseRemoteResultFromLog", () => {
	test("extracts the result event and exit marker", async () => {
		const { parseRemoteResultFromLog } = await import(
			"../../cli/handlers/task.js"
		);
		const log = [
			"noise line",
			'{"type":"assistant","message":{}}',
			'{"type":"result","num_turns":3,"is_error":false,"result":"done","total_cost_usd":0.5,"usage":{"input_tokens":100,"output_tokens":50}}',
			"__FUSION_TASK_EXIT:0__",
		].join("\n");
		const parsed = parseRemoteResultFromLog(log);
		expect(parsed.exitCode).toBe(0);
		expect(parsed.result).not.toBeNull();
		expect(parsed.result?.turns).toBe(3);
		expect(parsed.result?.tokens).toBe(150);
		expect(parsed.result?.isError).toBe(false);
		expect(parsed.result?.resultText).toBe("done");
	});

	test("missing exit marker — unknown outcome", async () => {
		const { parseRemoteResultFromLog } = await import(
			"../../cli/handlers/task.js"
		);
		const parsed = parseRemoteResultFromLog("partial output, no marker");
		expect(parsed.exitCode).toBeNull();
		expect(parsed.result).toBeNull();
	});
});

describe("task start --remote end to end", () => {
	let configDir: string;
	let remoteBin: string;
	let sshStub: string;
	let prev: Record<string, string | undefined>;

	beforeEach(() => {
		configDir = mkdtempSync(join(tmpdir(), "f-task-"));
		// Remote fusion binary stub: emits a result event, exits 0.
		remoteBin = join(configDir, "remote-fusion.sh");
		writeFileSync(
			remoteBin,
			`#!/bin/bash
echo '{"type":"result","num_turns":1,"is_error":false,"result":"remote done","usage":{"input_tokens":10,"output_tokens":5}}'
exit 0
`,
		);
		chmodSync(remoteBin, 0o755);
		// SSH stub: ignores the host argument, runs the command locally.
		sshStub = join(configDir, "fake-ssh.sh");
		writeFileSync(
			sshStub,
			`#!/bin/bash
shift
exec bash -c "$*"
`,
		);
		chmodSync(sshStub, 0o755);
		prev = {
			FUSION_CODE_CONFIG_DIR: process.env.FUSION_CODE_CONFIG_DIR,
			FUSION_CODE_TASK_SSH_BIN: process.env.FUSION_CODE_TASK_SSH_BIN,
			FUSION_CODE_TASK_REMOTE_BIN: process.env.FUSION_CODE_TASK_REMOTE_BIN,
			FUSION_CODE_TASK_FUSION_BIN: process.env.FUSION_CODE_TASK_FUSION_BIN,
		};
		process.env.FUSION_CODE_CONFIG_DIR = configDir;
		process.env.FUSION_CODE_TASK_SSH_BIN = sshStub;
		process.env.FUSION_CODE_TASK_REMOTE_BIN = remoteBin;
	});

	afterEach(() => {
		for (const [k, v] of Object.entries(prev)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
		rmSync(configDir, { recursive: true, force: true });
	});

	test("start dispatches over ssh, reconcile completes the record", async () => {
		const { taskMain } = await import("../../cli/handlers/task.js");
		const repoDir = mkdtempSync(join(tmpdir(), "f-task-repo-"));
		process.exitCode = 0;
		await taskMain([
			"start",
			"--remote",
			"fakehost",
			"--cd",
			repoDir,
			"do remote work",
		]);
		expect(process.exitCode).toBe(0);
		// Reconcile only after the detached ssh stub has finished writing the log.
		const taskFiles = readdirSync(join(configDir, "tasks")).filter((file) =>
			file.endsWith(".json"),
		);
		expect(taskFiles.length).toBe(1);
		const taskId = taskFiles[0].slice(0, -".json".length);
		const logFile = join(configDir, "tasks", `${taskId}.log`);
		const deadline = Date.now() + 10_000;
		while (true) {
			const logText = existsSync(logFile) ? readFileSync(logFile, "utf8") : "";
			if (logText.includes("__FUSION_TASK_EXIT:0__")) break;
			if (Date.now() >= deadline)
				throw new Error(`remote log incomplete: ${logText}`);
			await Bun.sleep(50);
		}
		await Bun.sleep(100);
		await taskMain(["list"]);
		const files = readdirSync(join(configDir, "tasks")).filter((f) =>
			f.endsWith(".json"),
		);
		expect(files.length).toBe(1);
		const record = JSON.parse(
			readFileSync(join(configDir, "tasks", files[0]), "utf8"),
		) as {
			remote: { host: string; cwd: string };
			status: string;
			result: { isError: boolean; resultText: string; tokens: number };
		};
		expect(record.remote).toEqual({ host: "fakehost", cwd: repoDir });
		expect(record.status).toBe("completed");
		expect(record.result.isError).toBe(false);
		expect(record.result.resultText).toBe("remote done");
		expect(record.result.tokens).toBe(15);
		rmSync(repoDir, { recursive: true, force: true });
	});

	test("prompt shell substitutions remain literal on the remote host", async () => {
		const { taskMain } = await import("../../cli/handlers/task.js");
		const sentinel = join(configDir, "prompt-command-executed");
		process.exitCode = 0;
		await taskMain([
			"start",
			"--remote",
			"fakehost",
			"--cd",
			configDir,
			`$(touch ${sentinel})`,
		]);
		expect(process.exitCode).toBe(0);
		await Bun.sleep(1500);
		expect(existsSync(sentinel)).toBe(false);
	});
});
