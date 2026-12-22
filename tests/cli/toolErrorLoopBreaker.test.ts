import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI_ENTRY = join(import.meta.dir, "../../src/entrypoints/cli.tsx");

// #227: end-to-end wire test for the tool-error circuit breaker. A mock
// Anthropic-compatible endpoint always answers with the same Read tool_use
// on a nonexistent path — the exact loop shape from the issue (one full
// request per turn, error fed back, model never self-corrects). The breaker
// must abort the one-shot task after 5 consecutive identical errors with a
// structured error_tool_error_loop result and exit code 1, instead of
// looping forever.

const MISSING_PATH = "/nonexistent/fusion-code-circuit-breaker-test/file.txt";

function sseResponse(
	toolName = "Read",
	toolInput: Record<string, unknown> = { file_path: MISSING_PATH },
): Response {
	const events = [
		`event: message_start\ndata: ${JSON.stringify({
			type: "message_start",
			message: {
				id: "msg_circuit",
				type: "message",
				role: "assistant",
				model: "test-model",
				content: [],
				stop_reason: null,
				usage: { input_tokens: 10, output_tokens: 5 },
			},
		})}\n\n`,
		`event: content_block_start\ndata: ${JSON.stringify({
			type: "content_block_start",
			index: 0,
			content_block: {
				type: "tool_use",
				id: "toolu_circuit",
				name: toolName,
				input: {},
			},
		})}\n\n`,
		`event: content_block_delta\ndata: ${JSON.stringify({
			type: "content_block_delta",
			index: 0,
			delta: {
				type: "input_json_delta",
				partial_json: JSON.stringify(toolInput),
			},
		})}\n\n`,
		`event: content_block_stop\ndata: ${JSON.stringify({
			type: "content_block_stop",
			index: 0,
		})}\n\n`,
		`event: message_delta\ndata: ${JSON.stringify({
			type: "message_delta",
			delta: { stop_reason: "tool_use" },
			usage: { output_tokens: 10 },
		})}\n\n`,
		`event: message_stop\ndata: ${JSON.stringify({
			type: "message_stop",
		})}\n\n`,
	].join("");
	return new Response(events, {
		status: 200,
		headers: {
			"content-type": "text/event-stream",
		},
	});
}

function textSseResponse(): Response {
	const events = [
		`event: message_start\ndata: ${JSON.stringify({
			type: "message_start",
			message: {
				id: "msg_complete",
				type: "message",
				role: "assistant",
				model: "test-model",
				content: [],
				stop_reason: null,
				usage: { input_tokens: 10, output_tokens: 5 },
			},
		})}\n\n`,
		`event: content_block_start\ndata: ${JSON.stringify({
			type: "content_block_start",
			index: 0,
			content_block: { type: "text", text: "" },
		})}\n\n`,
		`event: content_block_delta\ndata: ${JSON.stringify({
			type: "content_block_delta",
			index: 0,
			delta: { type: "text_delta", text: "Done" },
		})}\n\n`,
		`event: content_block_stop\ndata: ${JSON.stringify({
			type: "content_block_stop",
			index: 0,
		})}\n\n`,
		`event: message_delta\ndata: ${JSON.stringify({
			type: "message_delta",
			delta: { stop_reason: "end_turn" },
			usage: { output_tokens: 10 },
		})}\n\n`,
		`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
	].join("");
	return new Response(events, {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});
}

const tempDirs: string[] = [];

afterAll(() => {
	for (const dir of tempDirs) {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("tool error circuit breaker (one-shot -p)", () => {
	test("aborts after 5 consecutive identical tool errors with structured result", async () => {
		let requestCount = 0;
		const server = Bun.serve({
			port: 0,
			fetch: (req) => {
				const url = new URL(req.url);
				if (req.method === "POST" && url.pathname === "/v1/messages") {
					requestCount++;
					return sseResponse();
				}
				return new Response("not found", { status: 404 });
			},
		});

		const configDir = mkdtempSync(join(tmpdir(), "fc-circuit-"));
		const workDir = mkdtempSync(join(tmpdir(), "fc-circuit-cwd-"));
		tempDirs.push(configDir, workDir);

		try {
			const proc = Bun.spawn(
				[
					"bun",
					CLI_ENTRY,
					"-p",
					"Read the target file.",
					"--model",
					"test-model",
					"--output-format",
					"json",
					"--dangerously-skip-permissions",
				],
				{
					cwd: workDir,
					env: {
						...process.env,
						NODE_ENV: "test",
						FUSION_BASE_URL: `http://127.0.0.1:${server.port}`,
						FUSION_CLIENT_KEY: "test-key",
						FUSION_CODE_CONFIG_DIR: configDir,
						FUSION_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
						DISABLE_AUTOUPDATER: "1",
						DISABLE_TELEMETRY: "1",
						FUSION_MLX_DISABLED: "1",
					},
					stdout: "pipe",
					stderr: "pipe",
				},
			);

			const killTimer = setTimeout(() => proc.kill(), 120_000);
			const [exitCode, stdout] = await Promise.all([
				proc.exited,
				new Response(proc.stdout).text(),
			]);
			clearTimeout(killTimer);
			const stderrText = await new Response(proc.stderr).text();

			expect(requestCount, stderrText).toBe(5);
			expect(exitCode, stderrText).toBe(1);
			expect(stdout, stderrText).toContain("error_tool_error_loop");
			// Read reports the failure cwd-relative, so assert on the
			// stable part of the error text, not the absolute input path.
			expect(stdout, stderrText).toContain("File does not exist");
		} finally {
			server.stop(true);
		}
	}, 180_000);

	test("--max-duration aborts a task that exceeds the wall-clock limit", async () => {
		const server = Bun.serve({
			port: 0,
			fetch: (req) => {
				const url = new URL(req.url);
				if (req.method === "POST" && url.pathname === "/v1/messages") {
					// Slow-walk each turn past the 1s budget.
					return new Promise<Response>((resolve) => {
						setTimeout(() => resolve(sseResponse()), 1200);
					});
				}
				return new Response("not found", { status: 404 });
			},
		});

		const configDir = mkdtempSync(join(tmpdir(), "fc-maxdur-"));
		const workDir = mkdtempSync(join(tmpdir(), "fc-maxdur-cwd-"));
		tempDirs.push(configDir, workDir);

		try {
			const proc = Bun.spawn(
				[
					"bun",
					CLI_ENTRY,
					"-p",
					"Read the target file.",
					"--model",
					"test-model",
					"--output-format",
					"json",
					"--dangerously-skip-permissions",
					"--max-duration",
					"2",
				],
				{
					cwd: workDir,
					env: {
						...process.env,
						NODE_ENV: "test",
						FUSION_BASE_URL: `http://127.0.0.1:${server.port}`,
						FUSION_CLIENT_KEY: "test-key",
						FUSION_CODE_CONFIG_DIR: configDir,
						FUSION_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
						DISABLE_AUTOUPDATER: "1",
						DISABLE_TELEMETRY: "1",
						FUSION_MLX_DISABLED: "1",
						// widen the breaker so the duration guard is what fires
						FUSION_CODE_MAX_CONSECUTIVE_TOOL_ERRORS: "999",
					},
					stdout: "pipe",
					stderr: "pipe",
				},
			);

			const killTimer = setTimeout(() => proc.kill(), 120_000);
			const [exitCode, stdout] = await Promise.all([
				proc.exited,
				new Response(proc.stdout).text(),
			]);
			clearTimeout(killTimer);
			const stderrText = await new Response(proc.stderr).text();

			expect(exitCode, stderrText).toBe(1);
			expect(stdout, stderrText).toContain("error_max_duration");
		} finally {
			server.stop(true);
		}
	}, 180_000);

	test("--max-duration interrupts a hanging Bash command with terminal usage", async () => {
		const server = Bun.serve({
			port: 0,
			fetch: (req) => {
				const url = new URL(req.url);
				if (req.method === "POST" && url.pathname === "/v1/messages") {
					return sseResponse("Bash", {
						command: "sleep 60 2>&1 | tail -5",
						description: "Wait until the query deadline aborts the command",
					});
				}
				return new Response("not found", { status: 404 });
			},
		});
		const configDir = mkdtempSync(join(tmpdir(), "fc-maxdur-bash-"));
		const workDir = mkdtempSync(join(tmpdir(), "fc-maxdur-bash-cwd-"));
		tempDirs.push(configDir, workDir);
		let proc: ReturnType<typeof Bun.spawn> | undefined;
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		try {
			proc = Bun.spawn(
				[
					"bun",
					CLI_ENTRY,
					"-p",
					"Run the requested shell command.",
					"--model",
					"test-model",
					"--output-format",
					"json",
					"--dangerously-skip-permissions",
					"--max-duration",
					"2",
				],
				{
					cwd: workDir,
					env: {
						...process.env,
						NODE_ENV: "test",
						FUSION_BASE_URL: `http://127.0.0.1:${server.port}`,
						FUSION_CLIENT_KEY: "test-key",
						FUSION_CODE_CONFIG_DIR: configDir,
						FUSION_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
						DISABLE_AUTOUPDATER: "1",
						DISABLE_TELEMETRY: "1",
						FUSION_MLX_DISABLED: "1",
					},
					stdout: "pipe",
					stderr: "pipe",
				},
			);
			killTimer = setTimeout(() => proc.kill(), 20_000);
			const [exitCode, stdout] = await Promise.all([
				proc.exited,
				new Response(proc.stdout).text(),
			]);
			const stderrText = await new Response(proc.stderr).text();
			const jsonStart = stdout.indexOf('{"type":"result"');
			expect(jsonStart, stdout).toBeGreaterThanOrEqual(0);
			const result = JSON.parse(stdout.slice(jsonStart).split("\n")[0].trim());

			expect(exitCode, stderrText).toBe(1);
			expect(result.subtype, stderrText).toBe("error_max_duration");
			expect(result.usage.input_tokens).toBeGreaterThan(0);
			expect(result.usage.output_tokens).toBeGreaterThan(0);
			expect(Object.keys(result.modelUsage)).toContain("test-model");
		} finally {
			if (killTimer !== undefined) clearTimeout(killTimer);
			if (proc?.exitCode === null) proc.kill();
			server.stop(true);
		}
	}, 30_000);

	test("--max-duration terminates a Docker shell-prefix pipeline with terminal usage", async () => {
		let containerId: string;
		try {
			containerId = execFileSync(
				"docker",
				["run", "-d", "ubuntu:24.04", "sleep", "60"],
				{ encoding: "utf8", timeout: 60_000 },
			).trim();
		} catch (error) {
			throw new Error(
				"Docker is required for the shell-prefix deadline regression",
				{
					cause: error,
				},
			);
		}
		let toolRequests = 0;
		const server = Bun.serve({
			port: 0,
			fetch: (req) => {
				const url = new URL(req.url);
				if (req.method === "POST" && url.pathname === "/v1/messages") {
					toolRequests++;
					if (toolRequests === 1) {
						return sseResponse("Bash", {
							command: "tail -f /dev/null 2>&1 | tail -5",
							description: "Run a pipeline through the Docker shell wrapper",
							timeout: 1000,
						});
					}
					return new Promise<Response>((resolve) => {
						setTimeout(() => resolve(textSseResponse()), 10_000);
					});
				}
				return new Response("not found", { status: 404 });
			},
		});
		const configDir = mkdtempSync(join(tmpdir(), "fc-maxdur-docker-"));
		const workDir = mkdtempSync(join(tmpdir(), "fc-maxdur-docker-cwd-"));
		tempDirs.push(configDir, workDir);
		const wrapper = join(workDir, "fc-exec");
		writeFileSync(
			wrapper,
			`#!/bin/sh\nexec docker exec -i ${containerId} bash "$@"\n`,
			{ mode: 0o755 },
		);
		let proc: ReturnType<typeof Bun.spawn> | undefined;
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		try {
			proc = Bun.spawn(
				[
					"bun",
					CLI_ENTRY,
					"-p",
					"Run the requested shell command.",
					"--model",
					"test-model",
					"--output-format",
					"stream-json",
					"--verbose",
					"--dangerously-skip-permissions",
					"--max-duration",
					"4",
				],
				{
					cwd: workDir,
					env: {
						...process.env,
						NODE_ENV: "test",
						FUSION_BASE_URL: `http://127.0.0.1:${server.port}`,
						FUSION_CLIENT_KEY: "test-key",
						FUSION_CODE_CONFIG_DIR: configDir,
						FUSION_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
						FUSION_CODE_SHELL_PREFIX: `${wrapper} -c`,
						BASH_DEFAULT_TIMEOUT_MS: "1000",
						DISABLE_AUTOUPDATER: "1",
						DISABLE_TELEMETRY: "1",
						FUSION_MLX_DISABLED: "1",
						FUSION_CODE_MAX_CONSECUTIVE_TOOL_ERRORS: "999",
					},
					stdout: "pipe",
					stderr: "pipe",
				},
			);
			killTimer = setTimeout(() => proc.kill(), 20_000);
			const [exitCode, stdout] = await Promise.all([
				proc.exited,
				new Response(proc.stdout).text(),
			]);
			const stderrText = await new Response(proc.stderr).text();
			const jsonStart = stdout.indexOf('{"type":"result"');
			expect(jsonStart, stdout).toBeGreaterThanOrEqual(0);
			const result = JSON.parse(stdout.slice(jsonStart).split("\n")[0].trim());
			expect(exitCode, stderrText).toBe(1);
			expect(result.subtype, stderrText).toBe("error_max_duration");
			expect(result.usage.input_tokens).toBeGreaterThan(0);
			expect(result.usage.output_tokens).toBeGreaterThan(0);
			expect(Object.keys(result.modelUsage)).toContain("test-model");
			expect(toolRequests, stderrText).toBe(2);
			const resultIndex = stdout.indexOf('{"type":"result"');
			expect(
				stdout.slice(resultIndex),
				"deadline result must be the final query",
			).not.toContain('{"type":"system","subtype":"init"');
		} finally {
			if (killTimer !== undefined) clearTimeout(killTimer);
			if (proc?.exitCode === null) proc.kill();
			server.stop(true);
			execFileSync("docker", ["rm", "-f", containerId], { stdio: "ignore" });
		}
	}, 90_000);

	test("--max-duration closes Docker streams and kills host wrappers during a later Bash call", async () => {
		const containerId = execFileSync(
			"docker",
			["run", "-d", "ubuntu:24.04", "sleep", "60"],
			{ encoding: "utf8", timeout: 60_000 },
		).trim();
		const configDir = mkdtempSync(join(tmpdir(), "fc-maxdur-repeat-"));
		const workDir = mkdtempSync(join(tmpdir(), "fc-maxdur-repeat-cwd-"));
		tempDirs.push(configDir, workDir);
		const wrapper = join(workDir, "fc-exec");
		const wrapperLog = join(workDir, "wrapper-pids");
		const streamPath = join(workDir, "stream.jsonl");
		writeFileSync(wrapperLog, "");
		writeFileSync(streamPath, "");
		writeFileSync(
			wrapper,
			`#!/bin/sh\nprintf '%s\\n' "$$" >> ${JSON.stringify(wrapperLog)}\nexec docker exec -i ${containerId} bash "$@"\n`,
			{ mode: 0o755 },
		);
		let toolRequests = 0;
		const server = Bun.serve({
			port: 0,
			fetch: (req) => {
				const url = new URL(req.url);
				if (req.method === "POST" && url.pathname === "/v1/messages") {
					toolRequests++;
					return sseResponse("Bash", {
						command: `exec tail -f /dev/null # ${toolRequests}`,
						description: `Repeat long-running Docker command ${toolRequests}`,
						timeout: toolRequests === 1 ? 100 : 60_000,
					});
				}
				return new Response("not found", { status: 404 });
			},
		});
		let proc: ReturnType<typeof Bun.spawn> | undefined;
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		try {
			const outputFd = openSync(streamPath, "a");
			proc = Bun.spawn(
				[
					"bun",
					CLI_ENTRY,
					"-p",
					"Run the requested shell commands.",
					"--model",
					"test-model",
					"--output-format",
					"stream-json",
					"--verbose",
					"--dangerously-skip-permissions",
					"--max-duration",
					"4",
				],
				{
					cwd: workDir,
					env: {
						...process.env,
						NODE_ENV: "test",
						FUSION_BASE_URL: `http://127.0.0.1:${server.port}`,
						FUSION_CLIENT_KEY: "test-key",
						FUSION_CODE_CONFIG_DIR: configDir,
						FUSION_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
						FUSION_CODE_SHELL_PREFIX: `${wrapper} -c`,
						BASH_DEFAULT_TIMEOUT_MS: "1000",
						DISABLE_AUTOUPDATER: "1",
						DISABLE_TELEMETRY: "1",
						FUSION_MLX_DISABLED: "1",
						FUSION_CODE_MAX_CONSECUTIVE_TOOL_ERRORS: "999",
					},
					stdout: outputFd,
					stderr: outputFd,
				},
			);
			killTimer = setTimeout(() => proc.kill(), 15_000);
			const exitCode = await proc.exited;
			clearTimeout(killTimer);
			const stdout = readFileSync(streamPath, "utf8");
			const lines = stdout.trim().split("\n");
			const resultLine = lines.find((line) =>
				line.startsWith('{"type":"result"'),
			);
			expect(resultLine, stdout).toBeDefined();
			const result = JSON.parse(resultLine!);
			expect(exitCode, stdout).toBe(1);
			expect(result.subtype, stdout).toBe("error_max_duration");
			expect(result.usage.input_tokens).toBeGreaterThan(0);
			expect(result.usage.output_tokens).toBeGreaterThan(0);
			expect(Object.keys(result.modelUsage)).toContain("test-model");
			expect(toolRequests, stdout).toBe(2);
			expect(
				stdout,
				"deadline must kill the later in-flight Bash call",
			).toContain("Exit code 137");
			expect(stdout.slice(stdout.indexOf(resultLine!))).not.toContain(
				'{"type":"system","subtype":"init"',
			);
			const hostPids = existsSync(wrapperLog)
				? readFileSync(wrapperLog, "utf8")
						.trim()
						.split("\n")
						.filter(Boolean)
						.map(Number)
				: [];
			expect(hostPids.length).toBeGreaterThanOrEqual(2);
			await Bun.sleep(500);
			for (const pid of hostPids) {
				const check = spawnSync("kill", ["-0", String(pid)]);
				expect(check.status, `host Docker process ${pid} survived`).not.toBe(0);
			}
			for (const line of lines) {
				expect(() => JSON.parse(line), line).not.toThrow();
			}
		} finally {
			if (killTimer !== undefined) clearTimeout(killTimer);
			if (proc?.exitCode === null) proc.kill();
			server.stop(true);
			execFileSync("docker", ["rm", "-f", containerId], { stdio: "ignore" });
		}
	}, 60_000);

	test("--max-duration closes the stream after six auto-backgrounded Docker calls and a seventh at the deadline", async () => {
		const containerId = execFileSync(
			"docker",
			["run", "-d", "ubuntu:24.04", "sleep", "60"],
			{ encoding: "utf8", timeout: 60_000 },
		).trim();
		const configDir = mkdtempSync(join(tmpdir(), "fc-maxdur-seven-"));
		const workDir = mkdtempSync(join(tmpdir(), "fc-maxdur-seven-cwd-"));
		tempDirs.push(configDir, workDir);
		const wrapper = join(workDir, "fc-exec");
		const wrapperLog = join(workDir, "wrapper-pids");
		const streamPath = join(workDir, "stream.jsonl");
		writeFileSync(wrapperLog, "");
		writeFileSync(streamPath, "");
		writeFileSync(
			wrapper,
			`#!/bin/sh\nprintf '%s\\n' "$$" >> ${JSON.stringify(wrapperLog)}\nif [ "$(wc -l < ${JSON.stringify(wrapperLog)})" -eq 7 ]; then sleep 4; fi\nexec docker exec -i ${containerId} bash "$@"\n`,
			{ mode: 0o755 },
		);
		let toolRequests = 0;
		const server = Bun.serve({
			port: 0,
			fetch: (req) => {
				const url = new URL(req.url);
				if (req.method === "POST" && url.pathname === "/v1/messages") {
					toolRequests++;
					return sseResponse("Bash", {
						command: `exec tail -f /dev/null # ${toolRequests}`,
						description: `Repeat Docker auto-background transition ${toolRequests}`,
					});
				}
				return new Response("not found", { status: 404 });
			},
		});
		let proc: ReturnType<typeof Bun.spawn> | undefined;
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		try {
			const outputFd = openSync(streamPath, "a");
			proc = Bun.spawn(
				[
					"bun",
					CLI_ENTRY,
					"-p",
					"Run seven shell commands.",
					"--model",
					"test-model",
					"--output-format",
					"stream-json",
					"--verbose",
					"--dangerously-skip-permissions",
					"--max-duration",
					"14",
				],
				{
					cwd: workDir,
					env: {
						...process.env,
						NODE_ENV: "test",
						FUSION_BASE_URL: `http://127.0.0.1:${server.port}`,
						FUSION_CLIENT_KEY: "test-key",
						FUSION_CODE_CONFIG_DIR: configDir,
						FUSION_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
						FUSION_CODE_SHELL_PREFIX: `${wrapper} -c`,
						BASH_DEFAULT_TIMEOUT_MS: "1000",
						DISABLE_AUTOUPDATER: "1",
						DISABLE_TELEMETRY: "1",
						FUSION_MLX_DISABLED: "1",
						FUSION_CODE_MAX_CONSECUTIVE_TOOL_ERRORS: "999",
					},
					stdout: outputFd,
					stderr: outputFd,
				},
			);
			killTimer = setTimeout(() => proc.kill(), 30_000);
			const exitCode = await proc.exited;
			clearTimeout(killTimer);
			const stdout = readFileSync(streamPath, "utf8");
			const lines = stdout.trim().split("\n");
			const resultLine = lines.find((line) =>
				line.startsWith('{"type":"result"'),
			);
			expect(resultLine, stdout).toBeDefined();
			const result = JSON.parse(resultLine!);
			expect(exitCode, stdout).toBe(1);
			expect(result.subtype, stdout).toBe("error_max_duration");
			expect(result.usage.input_tokens).toBeGreaterThan(0);
			expect(result.usage.output_tokens).toBeGreaterThan(0);
			expect(Object.keys(result.modelUsage)).toContain("test-model");
			expect(toolRequests, stdout).toBe(7);
			const hostPids = readFileSync(wrapperLog, "utf8")
				.trim()
				.split("\n")
				.filter(Boolean)
				.map(Number);
			expect(hostPids.length).toBe(7);
			await Bun.sleep(500);
			for (const pid of hostPids) {
				const check = spawnSync("kill", ["-0", String(pid)]);
				expect(check.status, `host Docker process ${pid} survived`).not.toBe(0);
			}
			for (const line of lines) {
				expect(() => JSON.parse(line), line).not.toThrow();
			}
		} finally {
			if (killTimer !== undefined) clearTimeout(killTimer);
			if (proc?.exitCode === null) proc.kill();
			server.stop(true);
			execFileSync("docker", ["rm", "-f", containerId], { stdio: "ignore" });
		}
	}, 60_000);

	test("--max-turns cancels background shells and closes a one-shot stream", async () => {
		const configDir = mkdtempSync(join(tmpdir(), "fc-maxturns-bg-"));
		const workDir = mkdtempSync(join(tmpdir(), "fc-maxturns-bg-cwd-"));
		tempDirs.push(configDir, workDir);
		const markerPath = join(workDir, "background-finished");
		const server = Bun.serve({
			port: 0,
			fetch: (req) => {
				const url = new URL(req.url);
				if (req.method === "POST" && url.pathname === "/v1/messages") {
					return sseResponse("Bash", {
						command: `sleep 30; printf done > ${JSON.stringify(markerPath)}`,
						description: "Keep a background task running past the turn limit",
						run_in_background: true,
					});
				}
				return new Response("not found", { status: 404 });
			},
		});
		let proc: ReturnType<typeof Bun.spawn> | undefined;
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		try {
			proc = Bun.spawn(
				[
					"bun",
					CLI_ENTRY,
					"-p",
					"Start the requested background command.",
					"--model",
					"test-model",
					"--output-format",
					"stream-json",
					"--verbose",
					"--dangerously-skip-permissions",
					"--max-turns",
					"1",
				],
				{
					cwd: workDir,
					env: {
						...process.env,
						NODE_ENV: "test",
						FUSION_BASE_URL: `http://127.0.0.1:${server.port}`,
						FUSION_CLIENT_KEY: "test-key",
						FUSION_CODE_CONFIG_DIR: configDir,
						FUSION_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
						DISABLE_AUTOUPDATER: "1",
						DISABLE_TELEMETRY: "1",
						FUSION_MLX_DISABLED: "1",
					},
					stdout: "pipe",
					stderr: "pipe",
				},
			);
			killTimer = setTimeout(() => proc.kill(), 12_000);
			const [exitCode, stdout] = await Promise.all([
				proc.exited,
				new Response(proc.stdout).text(),
			]);
			const stderrText = await new Response(proc.stderr).text();
			const resultLine = stdout
				.split("\n")
				.find((line) => line.startsWith('{"type":"result"'));
			expect(resultLine, stdout + stderrText).toBeDefined();
			const result = JSON.parse(resultLine!);
			expect(exitCode, stderrText).toBe(1);
			expect(result.subtype, stderrText).toBe("error_max_turns");
			expect(result.usage.input_tokens).toBeGreaterThan(0);
			expect(result.usage.output_tokens).toBeGreaterThan(0);
			expect(Object.keys(result.modelUsage)).toContain("test-model");
			expect(existsSync(markerPath)).toBe(false);
		} finally {
			if (killTimer !== undefined) clearTimeout(killTimer);
			if (proc?.exitCode === null) proc.kill();
			server.stop(true);
		}
	}, 30_000);
});
