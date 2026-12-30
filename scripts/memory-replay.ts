// Real-engine memory replay driver: reproduces live-session RSS bloat by
// driving one CLI process through N real tool-loop turns against the local
// gateway. Companion to scripts/memory-soak.ts (mock server, no tools).
// Usage: FUSION_CLIENT_KEY must be set in env. See docs/memory-optimization.md.
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

const { values: args } = parseArgs({
    options: {
        bin: { type: "string", default: "./fusion-code" },
        turns: { type: "string", default: "100" },
    },
});

const BIN = args.bin;
const TURNS = Number(args.turns ?? 100);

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

const configDir = mkdtempSync(join(tmpdir(), "fc-replay-"));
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
        "--dangerously-skip-permissions",
    ],
    {
        env: {
            ...process.env,
            FUSION_CODE_CONFIG_DIR: configDir,
            FUSION_CODE_MEMORY_PROBE: "1",
            FUSION_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
            DISABLE_AUTOUPDATER: "1",
            DISABLE_TELEMETRY: "1",
            PATH: process.env.PATH ?? "/usr/bin:/bin",
        },
        stdio: ["pipe", "pipe", "pipe"],
    },
);

const rssByTurn: Array<{ turn: number; rssMb: number; heapMb: number }> = [];
const probeTail = (): void => {
    try {
        const lines = require("node:fs")
            .readFileSync(join(configDir, "..", "..", "..", "dev-null"), "utf8");
        void lines;
    } catch {
        // probe log lives under configDir; read lazily at end instead
    }
};
void probeTail;

let stderrTail = "";
child.stderr.on("data", (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString()).slice(-2000);
});

const stdin = child.stdin;
let turn = 0;
let buffer = "";

const promptFor = (t: number): string => {
    const i = t % 8;
    if (t % 5 === 0) return `run the shell command "wc -l src/mod${i}.ts" and report the count only.`;
    return `read src/mod${i}.ts and reply with its last export name only.`;
};

const writeTurn = (t: number): void => {
    if (!stdin.write(userTurn(promptFor(t)))) {
        stdin.once("drain", () => writeTurn(t));
    }
};

const stdoutDone = new Promise<void>((resolve) => {
    child.stdout.on("data", (chunk: Buffer) => {
        buffer += chunk.toString();
        let idx: number;
        while ((idx = buffer.indexOf("\n")) >= 0) {
            const line = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 1);
            if (!line.trim()) continue;
            let ev: any;
            try {
                ev = JSON.parse(line);
            } catch {
                continue;
            }
            if (ev.type === "result") {
                turn += 1;
                if (turn >= TURNS) {
                    stdin.end();
                    resolve();
                    return;
                }
                writeTurn(turn);
            }
        }
    });
});

writeTurn(0);

const timeout = setTimeout(() => {
    console.error(`REPLAY timed out after ${TURNS} turns at turn ${turn}`);
    child.kill("SIGKILL");
}, 30 * 60 * 1000);

await stdoutDone;
clearTimeout(timeout);

const exited = new Promise<void>((resolve) => child.on("exit", () => resolve()));
setTimeout(() => child.kill("SIGKILL"), 10000).unref();
await exited;

// Read the probe log: per-event rss/heap trajectory.
const probeLog = join(configDir, "memory-probe.log");
const probeLines = (await import("node:fs"))
    .readFileSync(probeLog, "utf8")
    .trim()
    .split("\n");
const userEvents = probeLines.filter((l) => l.includes("event=user"));
const sampleEvery = Math.max(1, Math.floor(userEvents.length / 20));
console.log("REPLAY rss trajectory (event=user samples):");
userEvents
    .filter((_, i) => i % sampleEvery === 0 || i === userEvents.length - 1)
    .forEach((l) => console.log("  " + l));

const wallS = ((Date.now() - started) / 1000).toFixed(1);
console.log(
    `REPLAY turns=${TURNS} wall_s=${wallS} config_dir=${configDir} exit=${child.exitCode}`,
);
if (stderrTail && process.env.REPLAY_STDERR) console.error(stderrTail);
process.exit(0);
