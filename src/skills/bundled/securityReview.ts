import { registerBundledSkill } from "../bundledSkills.js";

// P1-10 (#531): /security-review bundled skill. Complements /code-review
// (broad, severity-rated) with a dedicated adversarial security pass on the
// pending changes. Mirrors the reviewer service's security-review preset
// dimensions (services/review/reviewer.ts) so skill and service agree.

const SECURITY_REVIEW_PROMPT = `# Security Review

You are now in adversarial security-review mode. Hunt for exploitable issues
in the pending changes — assume the diff is untrusted input until proven
otherwise. Only report findings you can concretely demonstrate; no
speculative hardening noise.

## Hunt List

### 1. Injection
- Command injection (shell interpolation, unescaped exec args, shell-quote gaps)
- SQL / template / LDAP / NoSQL injection
- Path traversal (../ sequences, unvalidated join targets, symlink escape)
- Unsafe deserialization (JSON.parse into executable contexts, prototype pollution)

### 2. Credential & secret handling
- Secrets in code, logs, error messages, or test fixtures
- Tokens/keys passed via argv (visible in ps) instead of env/fd
- Credential material written to world-readable paths

### 3. Subprocess & sandbox
- Missing shell-quoting or arg-array bypass
- Sandbox escapes / over-broad permissions granted to make a command work
- cwd assumptions that break confinement

### 4. Web & data
- XSS (unescaped user content, dangerouslySetInnerHTML-style sinks)
- SSRF (user-controlled fetch targets, redirect following)
- Authorization gaps (missing access checks, IDOR)
- Insecure defaults (0.0.0.0 binds, disabled verification flags)

### 5. Supply chain
- New dependencies without pinning or provenance
- Code executing at install time (postinstall scripts)

## Output Format

For each finding:
- **severity**: critical | high | medium | low (critical = exploitable as-is)
- **location**: file:line
- **issue**: what an attacker does, step by step
- **fix**: concrete minimal change

Severity honesty matters more than volume: a clean review that says
"✅ No exploitable issues found" is a valid outcome. End with a verdict:
🔴 Request changes (any critical/high) · 🟡 Approve with suggestions ·
🟢 Approve.

## Scope

Review the pending changes (git diff / staged files). If the user passed a
specific path or PR, focus there.

Security note for this repo's own context: sensitive-file protection
(src/utils/sensitiveFiles.ts) and the audit log (src/services/audit/) are
non-overridable — flag any change that weakens them as critical.
`;

export function registerSecurityReviewSkill(): void {
	registerBundledSkill({
		name: "security-review",
		description:
			"Adversarial security review of pending changes: injection, credential handling, subprocess/sandbox escapes, web sinks, supply chain. Verdict + file:line findings.",
		whenToUse:
			'When the user says "security review", "check for vulnerabilities", "is this safe to ship", or before merging changes that touch auth, subprocesses, file handling, or network code.',
		argumentHint: "<file path, diff scope, or area to review>",
		userInvocable: true,
		async getPromptForCommand(args) {
			const scope = args.trim() || "the pending changes (git diff)";
			return [
				{
					type: "text",
					text: `${SECURITY_REVIEW_PROMPT}\n\n## Review Scope\n\n${scope}`,
				},
			];
		},
	});
}
