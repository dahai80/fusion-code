import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const runnerPath = resolve(
	dirname(fileURLToPath(import.meta.url)),
	"../tb2/run-a20.sh",
);
const runner = readFileSync(runnerPath, "utf8");

describe("A20 isolated host execution", () => {
	test("uses a worktree-local binary instead of replacing the operator binary", () => {
		expect(runner).toContain('HOST_BINARY="$REPO/dist/fusion-code"');
		expect(runner).toContain('FUSION_CODE_TB2_HOST_BINARY="$HOST_BINARY"');
		expect(runner).not.toContain("$HOME/.local/bin");
	});

	test("derives foreign-traffic exclusions from the selected model", () => {
		expect(runner).toContain("WATCH_EXCLUDE_PATTERN");
		expect(runner).toContain(
			'grep --line-buffered -v -F -e "$WATCH_EXCLUDE_PATTERN"',
		);
		expect(runner).toContain('WATCH_EXCLUDE_PATTERN="model=$MODEL"');
	});

	test("exports TB2_SOURCE_PATH for python heredocs", () => {
		expect(runner).toContain("export TB2_SOURCE_PATH=");
	});
});
