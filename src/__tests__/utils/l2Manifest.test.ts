import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { maybeAppendL2, isL2ManifestEnabled } from "../../utils/l2Manifest.js";

const tmpDirs: string[] = [];
afterEach(() => {
    delete process.env.FUSION_CODE_L2_MANIFEST;
    for (const dir of tmpDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
    }
});

function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "l2-test-"));
    tmpDirs.push(dir);
    return dir;
}

const base = {
    parentUuid: null,
    isSidechain: false,
    cwd: "/tmp",
    userType: "external",
    sessionId: "s1",
    version: "0.0.0",
    uuid: "u1",
    timestamp: "2026-12-02T04:00:00.000Z",
};

async function waitForFile(
    path: string,
    minLines: number,
    timeoutMs = 2000,
): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        // await between polls: a synchronous busy loop would block the
        // event loop and starve the serialized append chain itself
        await new Promise((r) => setTimeout(r, 10));
        try {
            const text = readFileSync(path, "utf8");
            if (text.trim().split("\n").length >= minLines) return text;
        } catch {
            // append is async fire-and-forget; poll briefly
        }
    }
    throw new Error(`l2 manifest file never reached ${minLines} lines: ${path}`);
}

describe("L2 event manifest", () => {
    it("is off by default", () => {
        expect(isL2ManifestEnabled()).toBe(false);
    });

    it("appends tool_use and tool_result records when enabled", async () => {
        process.env.FUSION_CODE_L2_MANIFEST = "1";
        const dir = makeTempDir();
        const transcript = join(dir, "session.jsonl");
        maybeAppendL2(transcript, {
            ...base,
            type: "assistant",
            message: {
                role: "assistant",
                content: [
                    {
                        type: "tool_use",
                        id: "toolu_1",
                        name: "Bash",
                        input: { command: "ls src" },
                    },
                ],
            },
        } as never);
        maybeAppendL2(transcript, {
            ...base,
            type: "user",
            message: {
                role: "user",
                content: [
                    {
                        type: "tool_result",
                        tool_use_id: "toolu_1",
                        content: "file.ts",
                        is_error: false,
                    },
                ],
            },
        } as never);
        const text = await waitForFile(join(dir, "session.events.jsonl"), 2);
        const rows = text
            .trim()
            .split("\n")
            .map((l) => JSON.parse(l) as Record<string, unknown>);
        expect(rows.length).toBe(2);
        expect(rows[0].kind).toBe("tool_use");
        expect(rows[0].tool).toBe("Bash");
        expect(rows[0].tool_use_id).toBe("toolu_1");
        expect(rows[1].kind).toBe("tool_result");
        expect(rows[1].is_error).toBe(false);
    });

    it("does not write when disabled", () => {
        const dir = makeTempDir();
        const transcript = join(dir, "session.jsonl");
        maybeAppendL2(transcript, {
            ...base,
            type: "assistant",
            message: {
                role: "assistant",
                content: [{ type: "text", text: "hi" }],
            },
        } as never);
        let appeared = false;
        try {
            readFileSync(join(dir, "session.events.jsonl"), "utf8");
            appeared = true;
        } catch {
            // expected
        }
        expect(appeared).toBe(false);
    });
});
