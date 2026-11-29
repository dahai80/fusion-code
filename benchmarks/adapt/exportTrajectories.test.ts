import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { exportRun } from "./exportTrajectories.js";

const dir = mkdtempSync(join(tmpdir(), "adapt-export-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function makeRun(rows: Array<Record<string, unknown>>, transcripts: Record<string, string>) {
    const run = join(dir, `run-${Math.random().toString(36).slice(2)}`);
    mkdirSync(run, { recursive: true });
    writeFileSync(
        join(run, "summary.json"),
        JSON.stringify({ model: "test-model", rows }),
    );
    for (const [id, lines] of Object.entries(transcripts)) {
        const data = Array.isArray(lines) ? lines.join("\n") : lines;
        writeFileSync(join(run, `${id}.transcript.jsonl`), data);
    }
    return run;
}

describe("exportTrajectories", () => {
    test("exports resolved tasks in fusion-eval schema v1", () => {
        const run = makeRun(
            [
                { id: "T01", resolved: true },
                { id: "T02", resolved: false },
            ],
            {
                T01: [
                    JSON.stringify({
                        type: "user",
                        message: { role: "user", content: "fix the bug" },
                    }),
                    JSON.stringify({
                        type: "assistant",
                        message: {
                            role: "assistant",
                            content: [
                                { type: "tool_use", name: "Bash" },
                                { type: "text", text: "done" },
                            ],
                        },
                    }),
                ],
            },
        );
        const out = join(dir, "out1.jsonl");
        exportRun(run, out, false);
        const recs = readOut(out);
        expect(recs.length).toBe(1);
        expect(recs[0].schema_version).toBe(1);
        expect(recs[0].task_id).toBe("T01");
        expect(recs[0].passed).toBe(true);
        expect(recs[0].arm).toBe("fusion-code");
        expect(recs[0].messages).toEqual([
            { role: "user", content: "fix the bug" },
            { role: "assistant", content: "done" },
        ]);
        // unresolved row excluded by default
        expect(recs.some((r: { task_id: string }) => r.task_id === "T02")).toBe(
            false,
        );
    });

    test("includeAll adds unresolved rows with passed=false", () => {
        const run = makeRun(
            [
                { id: "T01", resolved: false },
            ],
            {
                T01: JSON.stringify({
                    type: "user",
                    message: { role: "user", content: "hard task" },
                }),
            },
        );
        const out = join(dir, "out2.jsonl");
        exportRun(run, out, true);
        const recs = readOut(out);
        expect(recs.length).toBe(1);
        expect(recs[0].passed).toBe(false);
    });

    test("missing transcript warns and skips without failing the export", () => {
        const run = makeRun([{ id: "T09", resolved: true }], {});
        const out = join(dir, "out3.jsonl");
        exportRun(run, out, false);
        expect(readOut(out).length).toBe(0);
    });
});

function readOut(out: string) {
    return JSON.parse(
        `[${require("node:fs").readFileSync(out, "utf8").trim().split("\n").join(",")}]`,
    );
}
