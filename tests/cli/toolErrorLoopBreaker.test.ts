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

	test("--max-duration closes stream-json output and reaches forced process exit", async () => {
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
		const configDir = mkdtempSync(join(tmpdir(), "fc-maxdur-diag-"));
		const workDir = mkdtempSync(join(tmpdir(), "fc-maxdur-diag-cwd-"));
		tempDirs.push(configDir, workDir);
		const diagnosticsPath = join(workDir, "diagnostics.jsonl");
		const settings = {
			hooks: {
				SessionEnd: [
					{
						matcher: "",
						hooks: [{ type: "command", command: "exit 0", timeout: 1 }],
					},
				],
			},
		};
		writeFileSync(join(configDir, "settings.json"), JSON.stringify(settings));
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
						FUSION_CODE_DIAGNOSTICS_FILE: diagnosticsPath,
						FUSION_CODE_SESSIONEND_HOOKS_TIMEOUT_MS: "200",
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
			const diagnostics = existsSync(diagnosticsPath)
				? readFileSync(diagnosticsPath, "utf8")
						.trim()
						.split("\n")
						.map((line) => JSON.parse(line) as { event: string })
				: [];
			const events = diagnostics.map((entry) => entry.event);
			expect(exitCode, stderrText).toBe(1);
			expect(stdout, stderrText).toContain('"subtype":"error_max_duration"');
			const required = [
				"headless_terminal_result_received",
				"headless_terminal_result_enqueued",
				"headless_final_flush_started",
				"headless_final_flush_completed",
				"headless_output_close_requested",
				"headless_result_write_completed",
				"headless_output_iteration_completed",
				"headless_shutdown_requested",
				"shutdown_started",
				"shutdown_hooks_imported",
				"shutdown_cleanup_started",
				"shutdown_cleanup_completed",
				"shutdown_session_end_started",
				"shutdown_session_end_completed",
				"shutdown_trajectory_started",
				"shutdown_trajectory_completed",
				"shutdown_analytics_started",
				"shutdown_analytics_completed",
				"shutdown_force_exit_entered",
				"shutdown_process_exit_requested",
			];
			for (const event of required) {
				expect(
					events,
					diagnostics.map((entry) => JSON.stringify(entry)).join("\n"),
				).toContain(event);
			}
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

	test("--max-duration closes the stream with three background Docker calls and a foreground deadline", async () => {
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
		const registry = join(workDir, "exec-processes");
		const streamPath = join(workDir, "stream.jsonl");
		const stderrPath = join(workDir, "stderr.log");
		const diagnosticsPath = join(workDir, "diagnostics.jsonl");
		writeFileSync(wrapperLog, "");
		writeFileSync(streamPath, "");
		writeFileSync(stderrPath, "");
		writeFileSync(
			wrapper,
			`#!/bin/bash\nset -o pipefail\ncase "$2" in *"exec tail -f /dev/null"*) printf '%s\\n' "$$" >> ${JSON.stringify(wrapperLog)} ;; esac\ndocker exec -i ${containerId} bash -c 'stat=$(cat /proc/$$/stat) || exit 1; rest=\${stat##*) }; read -ra fields <<< "$rest"; printf "%s:%s\\n" $$ "\${fields[19]}" || exit 1; exec bash "$@"' fc-exec "$@" | {\n    IFS= read -r identity || exit 1\n    printf '%s\\n' "$identity" >> ${JSON.stringify(registry)} || exit 1\n    cat\n}\n`,
			{ mode: 0o755 },
		);
		writeFileSync(
			join(configDir, "settings.json"),
			JSON.stringify({
				hooks: {
					SessionEnd: [
						{
							matcher: "",
							hooks: [
								{
									type: "command",
									command:
										'node "/Users/dahai/.claude/scripts/remote-skill-update-check.js"',
								},
								{
									type: "command",
									command:
										"/usr/bin/env CLAUDE_CONFIG_DIR=/Users/dahai/.fusion-code /Users/dahai/.fusion-code/plugins/cache/tokeneconomizer/tokeneconomizer/local/scripts/te-hook",
									timeout: 10,
								},
							],
						},
					],
				},
			}),
		);
		let toolRequests = 0;
		const server = Bun.serve({
			port: 0,
			fetch: (req) => {
				const url = new URL(req.url);
				if (req.method === "GET" && url.pathname === "/v1/models") {
					return Response.json({
						object: "list",
						data: [
							{
								id: "test-model",
								object: "model",
								context_length: 32768,
								max_output_tokens: 8192,
							},
						],
					});
				}
				if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
					toolRequests++;
					const toolArguments = JSON.stringify({
						command: `exec tail -f /dev/null # ${toolRequests}`,
						description: `Repeat Docker shell transition ${toolRequests}`,
						...(toolRequests === 4 ? { timeout: 120000 } : {}),
					});
					const chunk = (
						delta: Record<string, unknown>,
						finishReason: string | null = null,
					) =>
						`data: ${JSON.stringify({
							id: `chatcmpl-${toolRequests}`,
							object: "chat.completion.chunk",
							created: 1,
							model: "test-model",
							choices: [{ index: 0, delta, finish_reason: finishReason }],
						})}\n\n`;
					const events = [
						chunk({
							role: "assistant",
							tool_calls: [
								{
									index: 0,
									id: `call_${toolRequests}`,
									type: "function",
									function: { name: "Bash", arguments: toolArguments },
								},
							],
						}),
						chunk({}, "tool_calls"),
						`data: ${JSON.stringify({
							id: `chatcmpl-${toolRequests}`,
							object: "chat.completion.chunk",
							created: 1,
							model: "test-model",
							choices: [],
							usage: {
								prompt_tokens: 10,
								completion_tokens: 10,
								total_tokens: 20,
							},
						})}\n\n`,
						"data: [DONE]\n\n",
					];
					return new Response(events.join(""), {
						status: 200,
						headers: { "content-type": "text/event-stream" },
					});
				}
				return new Response("not found", { status: 404 });
			},
		});
		let proc: ReturnType<typeof Bun.spawn> | undefined;
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		try {
			const outputFd = openSync(streamPath, "a");
			const stderrFd = openSync(stderrPath, "a");
			proc = Bun.spawn(
				[
					process.env.FUSION_CODE_TEST_BINARY || "bun",
					...(process.env.FUSION_CODE_TEST_BINARY ? [] : [CLI_ENTRY]),
					"-p",
					"Run four shell commands.",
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
						PATH: process.env.PATH,
						FUSION_MLX_BASE_URL: `http://127.0.0.1:${server.port}`,
						FUSION_AUTH_TOKEN: "test-key",
						FUSION_MODEL: "test-model",
						FUSION_MLX_MODEL: "test-model",
						FUSION_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
						FUSION_CODE_SHELL_PREFIX: `${wrapper} -c`,
						FUSION_CODE_DIAGNOSTICS_FILE: diagnosticsPath,
						// Hermetic config: without this the child loads the global
						// ~/.fusion-code settings and its PreToolUse hooks deny every
						// exec, turning the deadline regression into a runaway loop.
						FUSION_CODE_CONFIG_DIR: configDir,
						BASH_DEFAULT_TIMEOUT_MS: "1000",
						DISABLE_AUTOUPDATER: "1",
						DISABLE_TELEMETRY: "1",
						FUSION_CODE_MAX_CONSECUTIVE_TOOL_ERRORS: "999",
					},
					stdout: outputFd,
					stderr: stderrFd,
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
			expect(toolRequests, stdout).toBe(4);
			const hostPids = readFileSync(wrapperLog, "utf8")
				.trim()
				.split("\n")
				.filter(Boolean)
				.map(Number);
			expect(hostPids.length, stdout).toBe(4);
			await Bun.sleep(500);
			for (const pid of hostPids) {
				const check = spawnSync("kill", ["-0", String(pid)]);
				expect(check.status, `host Docker process ${pid} survived`).not.toBe(0);
			}
			for (const line of lines) {
				expect(() => JSON.parse(line), line).not.toThrow();
			}
			const diagnostics = readFileSync(diagnosticsPath, "utf8");
			expect(diagnostics).toContain("shutdown_process_exit_requested");
			expect(readFileSync(stderrPath, "utf8")).toContain("SessionEnd hook");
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
