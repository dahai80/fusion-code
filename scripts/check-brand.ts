#!/usr/bin/env bun
// P0-2 of the improvement roadmap (#531): de-brand regression guard.
//
// Scans src/ + web/ (excluding tests/vendor) for claude/anthropic mentions
// and fails on any hit that is not in the allowlist below. The allowlist is
// the CLOSED set of deliberately-kept references, established by the #516
// de-brand audit (closed 2026-12-12):
//   - model ids (claude-opus-4-6 etc., managed by @[MODEL LAUNCH])
//   - Anthropic wire-protocol identifiers (anthropic-beta/version headers,
//     api.anthropic.com firstParty endpoint, Anthropic-protocol type names)
//   - external product paths (claude_desktop_config.json import,
//     --target claude interop output format)
//   - the <claude-code-hint /> legacy stderr tag (compat, parser also accepts
//     <fusion-code-hint />)
//
// A NEW hit (not matching an allowlist rule) means someone reintroduced
// upstream branding into user-visible copy, env names, wire headers or
// identifiers. Fix the naming; extend the allowlist ONLY for a genuinely
// protocol-level reference, with a comment.
//
// Run: bun run scripts/check-brand.ts
// Wired into `bun run check` via package.json.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Glob } from "bun";

const ROOT = resolve(import.meta.dirname, "..");
const SCAN_DIRS = [resolve(ROOT, "src"), resolve(ROOT, "web")];
const EXCLUDE_SEGMENT = /(^|[/\\])(node_modules|__tests__|vendor|dist|\.next)([/\\]|$)/;
const FILE_EXCLUDE = /(^|[/\\])(bun\.lock|CHANGELOG\.md)$/;

// Allowlist: regex per line-match. Keep each rule commented — this list is
// the living record of "why this brand reference still exists".
const ALLOWLIST: Array<[RegExp, string]> = [
	// Model ids — protocol identifiers, @[MODEL LAUNCH] managed
	[/claude[-_](opus|sonnet|haiku|3|instant|trunk)/i, "model id"],
	[/CLAUDE_(OPUS|SONNET|HAIKU|3)/, "model id constant"],
	// Wire protocol headers / endpoints
	[/anthropic-beta|anthropic-version|anthropic-ratelimit/i, "protocol header"],
	[/api\.anthropic\.com|console\.anthropic\.com/, "anthropic host"],
	[/anthropic-dangerous-direct-browser-access/, "protocol header"],
	// Anthropic-protocol type/function names (internal, protocol-shaped)
	[/Anthropic(ApiError|StreamEvent|Wire|Message|Messages|Tool|Usage|Client|Protocol)/, "protocol type name"],
	[/\btoAnthropic[A-Z]/, "protocol converter fn"],
	[/\bgetAnthropic(Client|ApiKey|ApiKeyWithSource)\b/, "protocol client accessor"],
	[/\bisAnthropicAuthEnabled\b|\bisFirstPartyAnthropic[A-Za-z]*|\bAnthropicMessages\b/, "protocol helper"],
	[/anthropic\/alwaysLoad/, "MCP _meta namespace key"],
	[/anthropic[-_]?\d{4,}|^sk-ant-/, "key/arn namespace"],
	[/VERTEX_REGION_CLAUDE_/, "vertex region env prefix (dead provider path)"],
	// External product paths / interop (other products' own names)
	[/claude_desktop_config\.json/, "Claude Desktop import path"],
	[/-target claude\b|"claude"\s*[),;]/, "project-init interop target"],
	[/<claude-code-hint\b/, "legacy stderr hint tag (parser accepts both)"],
	[/claude-code-hints\.md/, "legacy tag spec doc reference"],
	// Internal-ant build tooling (USER_TYPE=ant gated, DCE'd in external builds)
	[/\bUSER_TYPE === "ant"\b|\bANT-ONLY\b|\bANT_ENVIRONMENT\b|\bANT_SERVICE\b|\bSTATSIG_FORD/, "internal-ant gating"],
	// Vendored / docs-referenced provenance
	[/upstream-provenance|div-anthropic/, "provenance docs"],
	// messages-protocol module internals (SDK-shaped types)
	[/Anthropic SDK|@anthropic-ai\/sdk/, "SDK removal provenance comment"],
	// fusion-mlx adapter: documents that claude-* aliases pass through
	[/claude- aliases pass through/, "mlx adapter alias note"],
	// External integration contracts: FUSION_CODE_ENTRYPOINT values set by the
	// (external) vscode/desktop/github-action integrations
	[/"claude-(vscode|desktop|code-github-action)"/, "external entrypoint value"],
	// Anthropic wire beta identifier (protocol value)
	[/"claude-code-20250219"/, "protocol beta id"],
	// Third-party CLI's own argument (uipro is an external tool)
	[/--ai claude\b/, "third-party CLI arg"],
	// Legacy upstream installer alias detection — the alias name IS the target
	[/alias\\s\+claude|alias claude|LEGACY_ALIAS_REGEX/, "legacy alias detection"],
	// External product name (import-from-Claude-Desktop feature)
	[/Claude Desktop/, "external product name"],
	// Protocol prose
	[/Anthropic-protocol/, "protocol prose"],
	// insights friction-type key kept for old analytics event compatibility
	[/claude_got_blocked/, "legacy analytics key"],
	// Marketplace impersonation blocklist — must name the vendor it blocks
	[/BLOCKED_OFFICIAL_NAME_PATTERN/, "impersonation blocklist"],
];

function isExcluded(path: string): boolean {
	if (EXCLUDE_SEGMENT.test(path)) return true;
	if (FILE_EXCLUDE.test(path)) return true;
	return false;
}

// Comment stripping, line-preserving (line numbers stay accurate):
// 1. block comments replaced by spaces (newlines kept)
// 2. whole-line comments ("//", "*", "/*" as first token) blanked
// 3. trailing line comments removed unless preceded by ":" (URL scheme)
// Regex-literal false positives are acceptable — the guard errs toward
// flagging, and the allowlist catches protocol-level references.
function stripComments(src: string): string {
	return src
		.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
		.split("\n")
		.map((l) =>
			/^\s*(\/\/|\*|\/\*)/.test(l)
				? ""
				: l.replace(/(?<!:)\/\/[^"']*$/, ""),
		)
		.join("\n");
}

function scan(dir: string): Array<{ file: string; line: number; text: string }> {
	const hits: Array<{ file: string; line: number; text: string }> = [];
	const glob = new Glob("**/*.{ts,tsx,js,jsx,json,md,html,css}");
	for (const rel of glob.scanSync({ cwd: dir, onlyFiles: true })) {
		const full = resolve(dir, rel);
		if (isExcluded(rel) || isExcluded(full)) continue;
		let src: string;
		try {
			src = readFileSync(full, "utf8");
		} catch {
			continue;
		}
		const lines = stripComments(src).split("\n");
		for (let i = 0; i < lines.length; i++) {
			if (!/claude|anthropic/i.test(lines[i] as string)) continue;
			const allow = ALLOWLIST.find(([re]) => re.test(lines[i] as string));
			if (allow) continue;
			hits.push({ file: full, line: i + 1, text: (lines[i] as string).trim() });
		}
	}
	return hits;
}

const all = SCAN_DIRS.flatMap(scan);
const key = (h: { file: string; line: number; text: string }) =>
	`${h.file.replace(`${ROOT}/`, "")}:${h.text.replace(/\s+/g, " ").slice(0, 100)}`;
const current = new Set(all.map(key));

// Ratchet baseline: the existing stock of naming-level residue (internal
// identifiers, legacy labels, tmp-file names) is FROZEN — hits may only
// shrink. A hit not in the baseline = NEW residue = FAIL. Regenerate only
// after removing hits: bun run scripts/check-brand.ts --update-baseline
const BASELINE_PATH = resolve(ROOT, "scripts/brand-baseline.json");
if (process.argv.includes("--update-baseline")) {
	const { writeFileSync } = await import("node:fs");
	writeFileSync(
		BASELINE_PATH,
		`${JSON.stringify([...current].sort(), null, "\t")}\n`,
	);
	console.log(`[brand-guard] baseline updated: ${current.size} entries`);
	process.exit(0);
}
const baseline: string[] = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
const baselineSet = new Set(baseline);

const newHits = all.filter((h) => !baselineSet.has(key(h)));
if (newHits.length > 0) {
	console.error(
		`[brand-guard] FAIL: ${newHits.length} NEW unallowlisted claude/anthropic reference(s) (baseline has ${baseline.length}):`,
	);
	for (const h of newHits.slice(0, 80)) {
		console.error(
			`  ${h.file.replace(`${ROOT}/`, "")}:${h.line}: ${h.text.slice(0, 140)}`,
		);
	}
	console.error(
		"  Fix the naming. Extend ALLOWLIST only for a genuinely protocol-level\n  reference, with a comment.",
	);
	process.exit(1);
}

const resolved = baseline.filter((k) => !current.has(k));
if (resolved.length > 0) {
	console.log(
		`[brand-guard] ${resolved.length} baseline entr(y|ies) resolved — run: bun run scripts/check-brand.ts --update-baseline`,
	);
}
console.log(
	`[brand-guard] OK: ${all.length} known references (baseline ${baseline.length}, no new)`,
);
