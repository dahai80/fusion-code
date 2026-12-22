import { afterEach, describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import { wrapSpawn } from "../../utils/ShellCommand.js";
import { TaskOutput } from "../../utils/task/TaskOutput.js";

const children: ReturnType<typeof spawn>[] = [];

afterEach(() => {
	for (const child of children) {
		if (child.pid && child.exitCode === null) {
			try {
				process.kill(-child.pid, "SIGKILL");
			} catch {}
		}
	}
	children.length = 0;
});

describe("ShellCommand abort", () => {
	it("keeps killing a backgrounded command when the task is cancelled", async () => {
		const child = spawn("sleep", ["30"], {
			detached: process.platform !== "win32",
		});
		children.push(child);
		const controller = new AbortController();
		const command = wrapSpawn(
			child,
			controller.signal,
			30_000,
			new TaskOutput("deadline-background", null),
		);
		expect(command.background("deadline-background")).toBe(true);
		controller.abort();
		const result = await command.result;
		expect(result.interrupted).toBe(true);
		expect(result.code).toBe(137);
	}, 10_000);
});
