import { appendFile as fsAppendFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Entry, TranscriptMessage } from "../types/logs.js";
import { logForDebugging } from "./debug.js";

// Folio-style L2 event manifest (papers-scan 2026-12-02 §4): an append-only
// per-session JSONL with one bounded record per tool_use / tool_result block.
// The transcript itself is the L3 record store; this manifest is the cheap
// runtime view that programmatic context folding and StopLoss-style monitors
// consume WITHOUT parsing multi-GB session files. Off by default
// (FUSION_CODE_L2_MANIFEST=1); fail-open, never blocks the write queue.

const MANIFEST_SCHEMA_VERSION = 1;
const MAX_FIELD_CHARS = 200;

export function isL2ManifestEnabled(): boolean {
    return process.env.FUSION_CODE_L2_MANIFEST === "1";
}

function bounded(value: unknown): string {
    const text = typeof value === "string" ? value : JSON.stringify(value) ?? "";
    return text.length > MAX_FIELD_CHARS
        ? text.slice(0, MAX_FIELD_CHARS) + "…"
        : text;
}

type L2Record = {
    schema_version: number;
    ts: string;
    kind: "tool_use" | "tool_result" | "text";
    tool?: string;
    tool_use_id?: string;
    is_error?: boolean;
    digest?: string;
    uuid: string;
};

function recordsFor(entry: TranscriptMessage): L2Record[] {
    // Message is a wide union; only SDK-shaped entries carry .message.content
    const content = (entry as { message?: { content?: unknown } }).message
        ?.content;
    if (!Array.isArray(content)) return [];
    const out: L2Record[] = [];
    for (const block of content) {
        if (block.type === "tool_use") {
            out.push({
                schema_version: MANIFEST_SCHEMA_VERSION,
                ts: entry.timestamp,
                kind: "tool_use",
                tool: block.name,
                tool_use_id: block.id,
                digest: bounded(block.input),
                uuid: entry.uuid,
            });
        } else if (block.type === "tool_result") {
            out.push({
                schema_version: MANIFEST_SCHEMA_VERSION,
                ts: entry.timestamp,
                kind: "tool_result",
                tool_use_id: block.tool_use_id,
                is_error: block.is_error === true,
                digest: bounded(block.content),
                uuid: entry.uuid,
            });
        } else if (block.type === "text" && entry.type === "assistant") {
            out.push({
                schema_version: MANIFEST_SCHEMA_VERSION,
                ts: entry.timestamp,
                kind: "text",
                digest: bounded(block.text),
                uuid: entry.uuid,
            });
        }
    }
    return out;
}

// Appends are serialized through one chain: fire-and-forget fsAppendFile
// calls can otherwise land out of order, and event order in the manifest
// is load-bearing for sequence-based consumers (StopLoss window features).
let appendChain: Promise<void> = Promise.resolve();

export function maybeAppendL2(filePath: string, entry: Entry): void {
    if (!isL2ManifestEnabled()) return;
    if (entry.type !== "user" && entry.type !== "assistant") return;
    try {
        const records = recordsFor(entry as TranscriptMessage);
        if (records.length === 0) return;
        const manifestPath = filePath.replace(/\.jsonl$/, ".events.jsonl");
        const data = records.map((r) => JSON.stringify(r)).join("\n") + "\n";
        appendChain = appendChain.then(() =>
            fsAppendFile(manifestPath, data, { mode: 0o600 }).catch((err) => {
                logForDebugging(`l2 manifest append failed: ${String(err)}`);
            }),
        );
    } catch (err) {
        // fail-open: the manifest is an observability sidecar, never a
        // blocker for the transcript write path
        logForDebugging(`l2 manifest record build failed: ${String(err)}`);
    }
}
