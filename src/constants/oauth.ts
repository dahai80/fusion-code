// OAuth constants — trimmed surface (P2 1102 cleanup + de-branding #419):
// the OAuth login/token-exchange/roles/api-key flows and the first-party
// api.anthropic.com base URL were removed. Only the keychain file suffix,
// legacy stored-token scope strings, and env-based endpoint overrides remain.

export function fileSuffixForOauthConfig(): string {
	if (process.env.FUSION_CODE_CUSTOM_OAUTH_URL) {
		return "-custom-oauth";
	}
	return "";
}

// Scope strings match legacy stored OAuth token files; no new tokens are
// issued (login flows removed). Kept only so stored-token reads keep working.
export const CLAUDE_AI_INFERENCE_SCOPE = "user:inference" as const;
export const CLAUDE_AI_PROFILE_SCOPE = "user:profile" as const;
export const OAUTH_BETA_HEADER = "oauth-2025-04-20" as const;
