import { logForDebugging } from "src/utils/debug.js";
import type { PlanNode } from "./plan.js";

// CODE-01 requirement 2: G0 enforcement, host-side. Model declarations are
// not trusted — scope and secrets are checked here against the actual diff.

// Glob-to-regex for the subset we accept: *, **, ? and literal segments.
// A glob not containing a slash matches a basename anywhere in the tree.
function globToRegExp(glob: string): RegExp {
	const trimmed = glob.trim();
	const hasSlash = trimmed.includes("/");
	const source = trimmed
		.split("/")
		.map((segment) =>
			segment
				.replace(/[.+^${}()|[\]\\]/g, "\\$&")
				.replace(/\*\*/g, "<GLOBSTAR>")
				.replace(/\*/g, "[^/]*")
				.replace(/\?/g, "[^/]")
				.replace(/<GLOBSTAR>/g, ".*"),
		)
		.join("/");
	return new RegExp(hasSlash ? `^${source}$` : `(^|/)${source}$`);
}

// Returns the changed files that fall OUTSIDE every scope glob of the node.
export function outOfScopeFiles(
	changedFiles: string[],
	node: PlanNode,
): string[] {
	const matchers = node.scopeGlobs.map(globToRegExp);
	const violations = changedFiles.filter(
		(file) => !matchers.some((matcher) => matcher.test(file)),
	);
	if (violations.length > 0) {
		logForDebugging(
			`unattendedRun scope gate: ${violations.length} out-of-scope files for node ${node.id}`,
		);
	}
	return violations;
}

const SECRET_PATTERNS: Array<[RegExp, string]> = [
	[/-----BEGIN [A-Z ]*PRIVATE KEY-----/, "private key block"],
	[/\bsk-[A-Za-z0-9_-]{16,}\b/, "sk- style API key"],
	[/\bgh[pousr]_[A-Za-z0-9]{20,}\b/, "GitHub token"],
	[/\bAKIA[0-9A-Z]{16}\b/, "AWS access key id"],
	[/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/, "Slack token"],
	[/\bgsk_[A-Za-z0-9]{20,}\b/, "Groq API key"],
	[/\bAIza[0-9A-Za-z_-]{30,}\b/, "Google API key"],
	[/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/, "JWT"],
];

// Scans added/modified diff content for credential-shaped strings.
export function findSecrets(
	diffText: string,
): Array<{ kind: string; line: string }> {
	const hits: Array<{ kind: string; line: string }> = [];
	for (const line of diffText.split("\n")) {
		// only inspect content that the change adds
		if (!line.startsWith("+") || line.startsWith("+++")) continue;
		for (const [pattern, kind] of SECRET_PATTERNS) {
			if (pattern.test(line)) {
				hits.push({ kind, line: line.slice(1, 200) });
			}
		}
	}
	if (hits.length > 0) {
		logForDebugging(
			`unattendedRun secrets gate: ${hits.length} credential-shaped hits blocked`,
		);
	}
	return hits;
}
