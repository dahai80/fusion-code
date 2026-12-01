// Outcome capture (issue #431) — emit accept/reject/revert/edit-after-accept
// signals for applied AI edits, local-first, consent-gated.
//
// Design constraints:
// - Consent gate: FUSION_CODE_OUTCOME_CAPTURE=1 (strict "1"). Default OFF =
//   zero events written, all recorders are cheap no-ops (byte-identical off).
// - Local-first storage: JSONL under ~/.fusion-code/outcomes/, one file per
//   UTC date (outcomes-YYYY-MM-DD.jsonl), same conventions as the audit log.
// - Schema-fixed fields only: NO prompt/completion content ever lands in an
//   event. File path is metadata (same policy as the audit log target field).
// - Correlation id: gateway passes a correlation id on LLM responses
//   (x-fusion-correlation-id response header); postMessages() captures it and
//   this module attaches the latest value to subsequent events. Round-trip
//   with gateway metadata rows is verified by integration test (issue #431).
// - Fail-open everywhere: any error in capture paths must never break the
//   tool call, rewind, or snapshot that triggered it.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { appendFile, mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getSessionId } from "src/bootstrap/state.js";
import { logForDebugging } from "src/utils/debug.js";
import { getClaudeConfigHomeDir } from "src/utils/envUtils.js";

const OUTCOME_DIR_NAME = "outcomes";
const OUTCOME_FILE_PREFIX = "outcomes-";
const CORRELATION_HEADER = "x-fusion-correlation-id";

export type OutcomeClass =
	| "accepted"
	| "rejected"
	| "reverted"
	| "edited_after_accept";

export type OutcomeEvent = {
	ts: string;
	session_id: string;
	edit_id: string;
	outcome: OutcomeClass;
	latency_from_proposal_ms?: number;
	correlation_id?: string;
	source: string;
	path?: string;
};

export type EditDecisionInput = {
	editId: string;
	allowed: boolean;
	latencyFromProposalMs?: number;
	path?: string;
	source?: string;
};

type AcceptedEditRecord = {
	editId: string;
	acceptedAt: number;
	settledHash?: string;
};

const acceptedEdits = new Map<string, AcceptedEditRecord>();
let latestCorrelationId: string | undefined;

export function isOutcomeCaptureEnabled(): boolean {
	return resolveOutcomeConsent().enabled;
}

// Outcome consent resolution (issue #442, follow-up to #431):
// 1. Gateway tenant config (gw#755 flag) — provisioned by the gateway admin
//    surface as <configDir>/tenant-policy.json with {"outcome_capture":
//    "on"|"off"}. A tenant-explicit OFF wins over the machine env; a
//    tenant-explicit ON wins over the machine env too (central opt-in).
// 2. Machine env FUSION_CODE_OUTCOME_CAPTURE (strict "1") — local-first v1.
// 3. Default OFF.
// Fail-closed: missing file falls through to env; malformed file or unknown
// value = resolution failure = OFF.
export type OutcomeConsentSource = "tenant" | "env" | "default-off";

export const TENANT_POLICY_FILE = "tenant-policy.json";

export function resolveOutcomeConsent(): {
	enabled: boolean;
	source: OutcomeConsentSource;
} {
	let raw: string;
	try {
		raw = readFileSync(
			join(getClaudeConfigHomeDir(), TENANT_POLICY_FILE),
			"utf-8",
		);
	} catch {
		// No tenant policy file (ENOENT etc.) — fall through to machine env.
		if (process.env.FUSION_CODE_OUTCOME_CAPTURE === "1") {
			return { enabled: true, source: "env" };
		}
		return { enabled: false, source: "default-off" };
	}
	try {
		const parsed = JSON.parse(raw) as { outcome_capture?: unknown };
		if (parsed.outcome_capture === "on") {
			return { enabled: true, source: "tenant" };
		}
		if (parsed.outcome_capture === "off") {
			return { enabled: false, source: "tenant" };
		}
	} catch {
		// Malformed JSON falls through: resolution failure = OFF (fail-closed).
	}
	return { enabled: false, source: "default-off" };
}

export function setOutcomeCorrelationId(id: string | undefined): void {
	latestCorrelationId = id;
}

export function getOutcomeCorrelationId(): string | undefined {
	return process.env.FUSION_CODE_CORRELATION_ID || latestCorrelationId;
}

function getOutcomeDir(): string {
	return join(getClaudeConfigHomeDir(), OUTCOME_DIR_NAME);
}

function getOutcomeFile(ts: Date): string {
	const date = ts.toISOString().slice(0, 10);
	return join(getOutcomeDir(), `${OUTCOME_FILE_PREFIX}${date}.jsonl`);
}

export async function recordOutcomeEvent(
	outcome: OutcomeClass,
	editId: string,
	opts: {
		latencyFromProposalMs?: number;
		source: string;
		path?: string;
	} ,
): Promise<void> {
	if (!isOutcomeCaptureEnabled()) return;
	try {
		const ts = new Date();
		const event: OutcomeEvent = {
			ts: ts.toISOString(),
			session_id: getSessionId(),
			edit_id: editId,
			outcome,
			source: opts.source,
		};
		if (opts.latencyFromProposalMs !== undefined) {
			event.latency_from_proposal_ms = opts.latencyFromProposalMs;
		}
		const correlationId = getOutcomeCorrelationId();
		if (correlationId) {
			event.correlation_id = correlationId;
		}
		if (opts.path) {
			event.path = opts.path;
		}
		await mkdir(getOutcomeDir(), { recursive: true });
		await appendFile(getOutcomeFile(ts), JSON.stringify(event) + "\n", "utf-8");
		logForDebugging(
			`[outcome] recorded ${outcome} edit=${editId} source=${opts.source}`,
		);
	} catch (error) {
		// Fail-open: capture must never break the caller.
		logForDebugging(
			`[outcome] record failed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

// Called from the permission decision path (toolExecution). Registers accepted
// edits so edit-after-accept can be detected later by content comparison.
export async function recordEditDecision(input: EditDecisionInput): Promise<void> {
	if (!isOutcomeCaptureEnabled()) return;
	try {
		const outcome: OutcomeClass = input.allowed ? "accepted" : "rejected";
		await recordOutcomeEvent(outcome, input.editId, {
			latencyFromProposalMs: input.latencyFromProposalMs,
			source: input.source ?? "permission",
			path: input.path,
		});
		if (input.allowed && input.path) {
			acceptedEdits.set(input.path, {
				editId: input.editId,
				acceptedAt: Date.now(),
			});
		}
	} catch (error) {
		logForDebugging(
			`[outcome] decision record failed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

async function hashFile(filePath: string): Promise<string | undefined> {
	try {
		const content = await readFile(filePath, "utf-8");
		return createHash("sha256").update(content).digest("hex");
	} catch {
		// File missing or unreadable — treat as unknown.
		return undefined;
	}
}

// Settle accepted edits at turn-end snapshot: record the post-edit content
// hash as the baseline. A later divergence from this hash means the file was
// modified outside the model's tracked edit chain.
export async function settleAcceptedEdits(trackedPaths: Iterable<string>): Promise<void> {
	if (!isOutcomeCaptureEnabled()) return;
	try {
		for (const path of trackedPaths) {
			const record = acceptedEdits.get(path);
			if (!record || record.settledHash !== undefined) continue;
			const hash = await hashFile(path);
			if (hash !== undefined) {
				record.settledHash = hash;
			}
		}
	} catch (error) {
		logForDebugging(
			`[outcome] settle failed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

// Detect edit-after-accept: called before a new tracked edit on the same
// path. If the settled post-accept hash diverges, the user edited the file
// after the accepted edit landed.
export async function detectEditAfterAccept(filePath: string): Promise<void> {
	if (!isOutcomeCaptureEnabled()) return;
	try {
		const record = acceptedEdits.get(filePath);
		if (!record || record.settledHash === undefined) return;
		const hash = await hashFile(filePath);
		if (hash !== undefined && hash !== record.settledHash) {
			await recordOutcomeEvent("edited_after_accept", record.editId, {
				source: "track_edit",
				path: filePath,
			});
			acceptedEdits.delete(filePath);
		}
	} catch (error) {
		logForDebugging(
			`[outcome] edit-after-accept check failed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

// Rewind: emit reverted for each restored file, drop pending accepted records.
export async function recordRewind(
	messageId: string,
	filesChanged: readonly string[],
): Promise<void> {
	if (!isOutcomeCaptureEnabled()) return;
	try {
		for (const path of filesChanged) {
			await recordOutcomeEvent("reverted", messageId, {
				source: "rewind",
				path,
			});
			acceptedEdits.delete(path);
		}
	} catch (error) {
		logForDebugging(
			`[outcome] rewind record failed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

// Export hook for the fusion-bench mining consumer (issue #431 scope 4):
// scan ~/.fusion-code/outcomes/*.jsonl, optionally filter by --since, write
// combined JSONL to destFile. Returns the number of events exported.
export async function exportOutcomes(opts: {
	destFile: string;
	sinceISO?: string;
}): Promise<{ count: number; destFile: string }> {
	const dir = getOutcomeDir();
	const since = opts.sinceISO ? Date.parse(opts.sinceISO) : undefined;
	const files = await readdir(dir).catch(() => [] as string[]);
	const matching = files
		.filter((f) => f.startsWith(OUTCOME_FILE_PREFIX) && f.endsWith(".jsonl"))
		.sort();
	const lines: string[] = [];
	for (const file of matching) {
		const content = await readFile(join(dir, file), "utf-8").catch(() => "");
		for (const line of content.split("\n")) {
			if (!line.trim()) continue;
			if (since !== undefined && !Number.isNaN(since)) {
				try {
					const parsed = JSON.parse(line) as OutcomeEvent;
					if (Date.parse(parsed.ts) < since) continue;
				} catch {
					// Malformed line: still export, consumer redacts/validates.
				}
			}
			lines.push(line);
		}
	}
	if (opts.destFile === "-") {
		for (const line of lines) console.log(line);
	} else {
		await mkdir(join(opts.destFile, ".."), { recursive: true });
		await writeFile(opts.destFile, lines.join("\n") + (lines.length ? "\n" : ""), "utf-8");
	}
	return { count: lines.length, destFile: opts.destFile };
}

// Test-only: clear in-memory state between simulated sessions.
export function resetOutcomeCaptureForTests(): void {
	acceptedEdits.clear();
	latestCorrelationId = undefined;
}

export async function outcomeStoreExists(): Promise<boolean> {
	try {
		await stat(getOutcomeDir());
		return true;
	} catch {
		return false;
	}
}

export { CORRELATION_HEADER };
