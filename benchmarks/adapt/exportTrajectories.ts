// #389 round-0 data pipeline: harness-gain run dir -> fusion-eval
// trajectory export format (schema_version 1), consumable by
// `fusion-trainer ft datasets from-eval --export`.
//
// Verified trajectories only by default (summary.json resolved=true).
// Messages mapping: transcript user text -> role user; assistant text
// blocks joined -> role assistant; tool_use / tool_result / thinking
// blocks are dropped (round-0 distills dialogue text, not tool traces —
// fusion-trainer's load_messages path consumes plain text messages).
// Limitation is recorded loudly in the manifest, not silently.

import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join, basename, resolve } from "node:path";

interface SummaryRow {
    id: string;
    resolved: boolean;
    timedOut?: boolean;
    wallSeconds?: number;
    tokensIn?: number;
    tokensOut?: number;
}
interface Summary {
    model?: string;
    date?: string;
    rows?: SummaryRow[];
}
interface TranscriptLine {
    type?: string;
    message?: {
        role?: string;
        content?:
            | string
            | Array<{ type?: string; text?: string; content?: unknown }>;
    };
}
interface ExportRecord {
    schema_version: 1;
    task_id: string;
    task_type: string;
    arm: string;
    model: string;
    passed: boolean;
    prompt: string;
    messages: Array<{ role: string; content: string }>;
    final_diff: null;
}

function textBlocks(content: TranscriptLine["message"]["content"]): string {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content
        .filter((b) => b?.type === "text" && typeof b.text === "string")
        .map((b) => b.text)
        .join("\n");
}

function transcriptToMessages(path: string): {
    messages: Array<{ role: string; content: string }>;
    prompt: string;
    droppedBlocks: number;
} {
    const messages: Array<{ role: string; content: string }> = [];
    let prompt = "";
    let droppedBlocks = 0;
    for (const line of readFileSync(path, "utf8").split("\n")) {
        if (!line.trim()) continue;
        let obj: TranscriptLine;
        try {
            obj = JSON.parse(line) as TranscriptLine;
        } catch {
            droppedBlocks += 1;
            continue;
        }
        const role = obj.message?.role;
        if (role === "user") {
            const text = textBlocks(obj.message?.content);
            // tool_result turns carry array content without text blocks
            if (!text.trim()) {
                droppedBlocks += 1;
                continue;
            }
            if (!prompt) prompt = text;
            messages.push({ role: "user", content: text });
        } else if (role === "assistant") {
            const text = textBlocks(obj.message?.content);
            if (!text.trim()) {
                droppedBlocks += 1;
                continue;
            }
            // merge consecutive assistant fragments into one turn
            const last = messages[messages.length - 1];
            if (last?.role === "assistant") {
                last.content += `\n${text}`;
            } else {
                messages.push({ role: "assistant", content: text });
            }
        }
    }
    return { messages, prompt, droppedBlocks };
}

export function exportRun(runDir: string, outPath: string, includeAll: boolean): void {
    const summaryPath = join(runDir, "summary.json");
    if (!existsSync(summaryPath)) {
        throw new Error(`summary.json not found in ${runDir}`);
    }
    const summary = JSON.parse(readFileSync(summaryPath, "utf8")) as Summary;
    const model = summary.model ?? "unset";
    const rows = (summary.rows ?? []).filter(
        (t) => t.resolved || includeAll,
    );
    const records: ExportRecord[] = [];
    const manifest: Record<string, unknown> = {
        source: basename(resolve(runDir)),
        model,
        includeAll,
        toolBlocksDropped: true,
        total: (summary.rows ?? []).length,
        exported: 0,
        skippedUnresolved: (summary.rows ?? []).length - rows.length,
    };
    for (const row of rows) {
        const tPath = join(runDir, `${row.id}.transcript.jsonl`);
        if (!existsSync(tPath)) {
            console.log(`[WARN] transcript missing for ${row.id}, skipping`);
            continue;
        }
        const { messages, prompt, droppedBlocks } = transcriptToMessages(tPath);
        if (!messages.length) {
            console.log(`[WARN] no exportable messages for ${row.id}, skipping`);
            continue;
        }
        records.push({
            schema_version: 1,
            task_id: row.id,
            task_type: "harness-gain",
            arm: "fusion-code",
            model,
            passed: row.resolved,
            prompt,
            messages,
            final_diff: null,
        });
        manifest[`dropped_${row.id}`] = droppedBlocks;
    }
    manifest.exported = records.length;
    mkdirSync(join(outPath, ".."), { recursive: true });
    const outLines = records
        .map((r) => JSON.stringify(r, null, 0))
        .join("\n");
    writeFileSync(outPath, outLines ? outLines + "\n" : "", "utf8");
    writeFileSync(
        outPath.replace(/\.jsonl$/, ".manifest.json"),
        JSON.stringify(manifest, null, 4) + "\n",
        "utf8",
    );
    console.log(
        `exported ${records.length} trajectories to ${outPath} (manifest alongside)`,
    );
}

if (import.meta.main) {
    const runDir = process.argv[2];
    const outPath = process.argv[3] ?? join(runDir ?? ".", "trajectories.jsonl");
    const includeAll = process.argv.includes("--all");
    if (!runDir) {
        console.error(
            "usage: bun run benchmarks/adapt/exportTrajectories.ts <runDir> [outPath] [--all]",
        );
        process.exit(1);
    }
    exportRun(runDir, outPath, includeAll);
}
