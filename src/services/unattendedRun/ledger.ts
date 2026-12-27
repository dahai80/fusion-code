import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { logForDebugging } from "src/utils/debug.js";

// CODE-01 requirement 3: durable run state. Progress restores from this
// ledger, never from chat history. A verified node is never re-applied and
// never double-charged; a node that failed with a fingerprint cannot be
// silently retried with the same fingerprint.

export type NodeStatus = "pending" | "applied" | "verified" | "failed";

export type NodeLedgerEntry = {
	status: NodeStatus;
	commit?: string;
	errorFingerprint?: string;
	errorSummary?: string;
	attempts: number;
	updatedAt: string;
};

export type RunLedger = {
	runId: string;
	planSha256: string;
	nodes: Record<string, NodeLedgerEntry>;
	updatedAt: string;
};

export class LedgerConflictError extends Error {}

function nowIso(): string {
	return new Date().toISOString();
}

export function ledgerPath(configHomeDir: string, runId: string): string {
	return join(
		configHomeDir,
		"unattended-runs",
		encodeURIComponent(runId),
		"ledger.json",
	);
}

export async function loadLedger(
	configHomeDir: string,
	runId: string,
): Promise<RunLedger | null> {
	const path = ledgerPath(configHomeDir, runId);
	try {
		const raw = await readFile(path, "utf8");
		const ledger = JSON.parse(raw) as RunLedger;
		if (ledger.runId !== runId) {
			throw new LedgerConflictError(
				`ledger at ${path} belongs to run ${ledger.runId}, expected ${runId}`,
			);
		}
		return ledger;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

export async function saveLedger(
	configHomeDir: string,
	ledger: RunLedger,
): Promise<void> {
	const path = ledgerPath(configHomeDir, ledger.runId);
	await mkdir(dirname(path), { recursive: true });
	ledger.updatedAt = nowIso();
	await writeFile(path, `${JSON.stringify(ledger, null, 4)}\n`, "utf8");
	logForDebugging(`unattendedRun ledger saved: ${path}`);
}

export function createLedger(runId: string, planSha256: string): RunLedger {
	return {
		runId,
		planSha256,
		nodes: {},
		updatedAt: nowIso(),
	};
}

export function ensureNode(
	ledger: RunLedger,
	nodeId: string,
): NodeLedgerEntry {
	let entry = ledger.nodes[nodeId];
	if (!entry) {
		entry = { status: "pending", attempts: 0, updatedAt: nowIso() };
		ledger.nodes[nodeId] = entry;
	}
	return entry;
}

export function markVerified(
	ledger: RunLedger,
	nodeId: string,
	commit: string,
): void {
	const entry = ensureNode(ledger, nodeId);
	if (entry.status === "verified") {
		throw new LedgerConflictError(
			`node ${nodeId} already verified at ${entry.commit}; refusing to re-verify`,
		);
	}
	entry.status = "verified";
	entry.commit = commit;
	entry.errorFingerprint = undefined;
	entry.errorSummary = undefined;
	entry.updatedAt = nowIso();
}

export function recordFailure(
	ledger: RunLedger,
	nodeId: string,
	fingerprint: string,
	summary: string,
): void {
	const entry = ensureNode(ledger, nodeId);
	if (entry.status === "verified") {
		throw new LedgerConflictError(
			`node ${nodeId} is verified; refusing to mark failed`,
		);
	}
	entry.status = "failed";
	entry.errorFingerprint = fingerprint;
	entry.errorSummary = summary;
	entry.attempts += 1;
	entry.updatedAt = nowIso();
}

export function markApplied(ledger: RunLedger, nodeId: string): void {
	const entry = ensureNode(ledger, nodeId);
	entry.status = "applied";
	entry.updatedAt = nowIso();
}

export type ResumePoint =
	| { action: "run_node"; nodeId: string }
	| { action: "run_complete" }
	| { action: "blocked"; nodeId: string; reason: string };

// Resume contract: first non-verified node in execution order. A failed node
// is only re-runnable with a DIFFERENT error fingerprint; same fingerprint
// means the same patch failed before and silent retry is forbidden.
export function resumePoint(
	ledger: RunLedger,
	executionOrder: string[],
	lastErrorFingerprint?: string,
): ResumePoint {
	for (const nodeId of executionOrder) {
		const entry = ledger.nodes[nodeId];
		if (!entry || entry.status === "pending") {
			return { action: "run_node", nodeId };
		}
		if (entry.status === "verified" || entry.status === "applied") {
			continue;
		}
		// failed
		if (
			lastErrorFingerprint &&
			entry.errorFingerprint === lastErrorFingerprint
		) {
			return {
				action: "blocked",
				nodeId,
				reason: `node ${nodeId} already failed with the same normalized error fingerprint; no silent retry`,
			};
		}
		return { action: "run_node", nodeId };
	}
	return { action: "run_complete" };
}
