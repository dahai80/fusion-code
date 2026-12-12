// Outcome capture CLI (issue #431) — export hook for the fusion-bench mining
// consumer.
//
// Subcommands:
//   fusion-code outcome export [--out FILE|-] [--since ISO8601]
//   fusion-code outcome status   — one-line effective consent state
//
// Source: ~/.fusion-code/outcomes/outcomes-*.jsonl (consent-gated store).
// Output: combined JSONL, one OutcomeEvent per line. "-" writes to stdout.

import {
	exportOutcomes,
	resolveOutcomeConsent,
} from "../../services/outcome/outcomeCapture.js";

interface ParsedFlags {
	out: string;
	since: string;
	positional: string[];
}

function parseFlags(args: string[]): ParsedFlags {
	const out: ParsedFlags = { out: "", since: "", positional: [] };
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === "--out") out.out = args[++i] ?? "";
		else if (a === "--since") out.since = args[++i] ?? "";
		else if (a) out.positional.push(a);
	}
	return out;
}

function usage(): void {
	console.log("Usage:");
	console.log("  fusion-code outcome export [--out FILE|-] [--since ISO8601]");
	console.log("  fusion-code outcome status");
}

export async function outcomeMain(args: string[]): Promise<void> {
	const sub = args[0]?.toLowerCase();
	const flags = parseFlags(args.slice(1));

	if (sub === "status") {
		const consent = resolveOutcomeConsent();
		console.log(
			`outcome capture: ${consent.enabled ? "on" : "off"} (source: ${consent.source})`,
		);
		return;
	}

	if (sub === "export") {
		const result = await exportOutcomes({
			destFile: flags.out || "-",
			sinceISO: flags.since || undefined,
		});
		if (flags.out && flags.out !== "-") {
			console.log(
				`exported ${result.count} outcome events → ${result.destFile}`,
			);
		}
		return;
	}

	usage();
	if (sub && sub !== "help") {
		process.exitCode = 1;
	}
}
