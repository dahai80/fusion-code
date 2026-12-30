// Memory soak harness: measures peak RSS of the CLI across N multi-turn
// conversations against a local mock OpenAI-compatible server. Companion to
// the memory-optimization effort (see docs/memory-optimization.md).
//
// Usage:
//   bun run scripts/memory-soak.ts --bin ./fusion-code --turns 200 --size-kb 256
//   bun run scripts/memory-soak.ts --bin /opt/homebrew/bin/fusion-code
//
// Output (single machine-readable line, for CI):
//   SOAK maxRSS_bytes=<n> turns=<n> size_kb=<n> wall_s=<t> exit=<code>
//
// The harness is fully hermetic: it starts its own mock server on an
// ephemeral port and points the child CLI at it via FUSION_BASE_URL, with an
// isolated FUSION_CODE_CONFIG_DIR so global user hooks/settings cannot leak
// in and skew the measurement.

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

function parseArgs(argv: string[]): Record<string, string> {
    const args: Record<string, string> = {};
    for (let i = 2; i < argv.length; i++) {
        const key = argv[i]?.replace(/^--/, "");
        const value = argv[i + 1];
        if (key && value !== undefined && !value.startsWith("--")) {
            args[key] = value;
            i++;
        }
    }
    return args;
}

const args = parseArgs(process.argv);
const BIN = args["bin"] ?? "./dist/fusion-code";
const TURNS = Number(args["turns"] ?? 200);
const SIZE_KB = Number(args["size-kb"] ?? 256);
const FILLER = "filler ".repeat((SIZE_KB * 1024) / 7);

let requestCount = 0;

function startMockServer(): Promise<{ server: Server; port: number }> {
    return new Promise((resolve) => {
        const server = createServer((req, res) => {
            if (process.env.SOAK_LOG_REQUESTS) {
                console.error(`MOCK ${req.method} ${req.url}`);
            }
            if (req.url === "/v1/models") {
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(
                    JSON.stringify({
                        data: [
                            {
                                id: "test-model",
                                object: "model",
                                context_length: 32768,
                                max_output_tokens: 8192,
                            },
                        ],
                    }),
                );
                return;
            }
            if (req.url === "/v1/messages") {
                requestCount++;
                // Anthropic-style SSE: message_start → content blocks → stop.
                // Payload split across chunks to exercise stream parsing.
                res.writeHead(200, {
                    "Content-Type": "text/event-stream",
                    "Cache-Control": "no-cache",
                });
                const ev = (event: string, data: unknown) => {
                    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
                };
                ev("message_start", {
                    type: "message_start",
                    message: {
                        id: `msg_soak_${requestCount}`,
                        type: "message",
                        role: "assistant",
                        model: "test-model",
                        content: [],
                        stop_reason: null,
                        usage: { input_tokens: 100, output_tokens: 0 },
                    },
                });
                ev("content_block_start", {
                    type: "content_block_start",
                    index: 0,
                    content_block: { type: "text", text: "" },
                });
                for (let c = 0; c < 4; c++) {
                    ev("content_block_delta", {
                        type: "content_block_delta",
                        index: 0,
                        delta: { type: "text_delta", text: FILLER },
                    });
                }
                ev("content_block_stop", {
                    type: "content_block_stop",
                    index: 0,
                });
                ev("message_delta", {
                    type: "message_delta",
                    delta: { stop_reason: "end_turn" },
                    usage: { output_tokens: 100 },
                });
                ev("message_stop", { type: "message_stop" });
                res.end();
                return;
            }
            res.writeHead(404);
            res.end();
        });
        server.listen(0, "127.0.0.1", () => {
            const addr = server.address();
            const port = typeof addr === "object" && addr ? addr.port : 0;
            resolve({ server, port });
        });
    });
}

function userTurn(text: string): string {
    return (
        JSON.stringify({
            type: "user",
            session_id: "",
            parent_tool_use_id: null,
            message: { role: "user", content: text },
        }) + "\n"
    );
}

async function main(): Promise<void> {
    const { server, port } = await startMockServer();
    const configDir = mkdtempSync(join(tmpdir(), "fc-soak-"));
    const started = Date.now();

    const child = spawn(
        BIN,
        [
            "--print",
            "--verbose",
            "--output-format",
            "stream-json",
            "--input-format",
            "stream-json",
            "--model",
            "test-model",
            "--dangerously-skip-permissions",
        ],
        {
            env: {
                FUSION_BASE_URL: `http://127.0.0.1:${port}`,
                FUSION_CLIENT_KEY: "soak-test-key",
                FUSION_MODEL: "test-model",
                FUSION_CODE_CONFIG_DIR: configDir,
                FUSION_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
                DISABLE_AUTOUPDATER: "1",
                DISABLE_TELEMETRY: "1",
                FUSION_MLX_DISABLED: "1",
                PATH: process.env.PATH ?? "/usr/bin:/bin",
            },
            stdio: ["pipe", "pipe", "pipe"],
        },
    );

    let stderrTail = "";
    let stdoutTail = "";
    child.stdout.on("data", (chunk: Buffer) => {
        stdoutTail = (stdoutTail + chunk.toString()).slice(-2000);
    });
    child.stderr.on("data", (chunk: Buffer) => {
        stderrTail = (stderrTail + chunk.toString()).slice(-2000);
    });

    // Feed all turns up front; the SDK stream-json protocol allows messages to
    // arrive while the agent is working — they are queued per turn.
    const stdin = child.stdin;
    for (let t = 1; t <= TURNS; t++) {
        if (!stdin.write(userTurn(`soak turn ${t}: reply with a summary.`))) {
            await new Promise<void>((resolve) => stdin.once("drain", resolve));
        }
    }
    stdin.end();

    const exit = await new Promise<number>((resolve) => {
        const timer = setTimeout(() => {
            console.error("SOAK timeout — killing child");
            child.kill("SIGKILL");
        }, 30 * 60_000);
        child.on("exit", (code) => {
            clearTimeout(timer);
            resolve(code ?? -1);
        });
    });

    const wallS = ((Date.now() - started) / 1000).toFixed(2);
    server.close();
    rmSync(configDir, { recursive: true, force: true });

    // maxRSS is measured by wrapping THIS harness: /usr/bin/time -l bun run
    // scripts/memory-soak.ts ... The time output (peak RSS line) lands on the
    // wrapper's stderr; scripts/memory-soak.sh parses it into the final SOAK
    // line. Inside the harness we can only report current RSS, not peak.
    const rssNow = process.memoryUsage().rss;
    if (exit !== 0) {
        console.error(`SOAK child exit=${exit} stderr tail:\n${stderrTail}`);
        console.error(`SOAK child stdout tail:\n${stdoutTail}`);
    }
    console.log(
        `SOAK rss_now_bytes=${rssNow} turns=${TURNS} size_kb=${SIZE_KB} wall_s=${wallS} exit=${exit}`,
    );
    process.exit(exit === 0 ? 0 : 1);
}

main().catch((error) => {
    console.error("SOAK harness error:", error);
    process.exit(1);
});
