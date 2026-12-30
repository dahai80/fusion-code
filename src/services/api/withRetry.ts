import { feature } from "bun:bundle";
import type { QuerySource } from "src/constants/querySource.js";
import type { SystemAPIErrorMessage } from "src/types/message.js";
import type { APIError } from "src/types/messages-protocol.js";
import { logForDebugging } from "src/utils/debug.js";
import { logError } from "src/utils/log.js";
import { createSystemAPIErrorMessage } from "src/utils/messages.js";
import {
	getAPIProvider,
	getAPIProviderForStatsig,
} from "src/utils/model/providers.js";
import {
	clearApiKeyHelperCache,
	getFusionAIOAuthTokens,
	handleOAuth401Error,
	isEnterpriseSubscriber,
	isFusionAISubscriber,
} from "../../utils/auth.js";
import { isEnvTruthy } from "../../utils/envUtils.js";
import { errorMessage } from "../../utils/errors.js";
import {
	type CooldownReason,
	handleFastModeOverageRejection,
	handleFastModeRejectedByAPI,
	isFastModeCooldown,
	isFastModeEnabled,
	triggerFastModeCooldown,
} from "../../utils/fastMode.js";
import { isFusionMlxProvider } from "../../utils/model/providers.js";
import { disableKeepAlive } from "../../utils/proxy.js";
import { sleep } from "../../utils/sleep.js";
import type { ThinkingConfig } from "../../utils/thinking.js";
import { getFeatureValue_CACHED_MAY_BE_STALE } from "../analytics/growthbook.js";
import {
	type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
	logEvent,
} from "../analytics/index.js";
import type { LlmClient } from "../llm/client.js";
// LLM adapter seam (Phase 5): shape-based detection replaces
// instanceof APIError/APIConnectionError/APIUserAbortError; accepts both the
// SDK-thrown APIError (flag off) and the seam-thrown LlmRequestError (flag on).
import {
	isApiErrorLike,
	isConnectionErrorLike,
	isDeterministicError,
	isTimeoutErrorLike,
} from "../llm/errors.js";
import { REPEATED_529_ERROR_MESSAGE } from "./errors.js";
import { extractConnectionErrorDetails } from "./errorUtils.js";

// Abort error factory: returns an Error with name="AbortError", recognizable
// by isAbortErrorLike. Replaces the SDK's new APIUserAbortError(); sleep's
// abortError option requires () => Error.
const abortError = (): Error => {
	const err = new Error("Request was aborted.");
	err.name = "AbortError";
	return err;
};

// Shape-based API error type (replaces the SDK APIError parameter): describes
// both the SDK APIError and the seam LlmRequestError.
// isApiErrorLike is its type guard; .status/.message/.headers/.requestID
// fields match the SDK.
type ApiErrorLike = {
	status?: number;
	message: string;
	headers?: { get?(name: string): string | null };
	requestID?: string;
};

const DEFAULT_MAX_RETRIES = 10;
const FLOOR_OUTPUT_TOKENS = 3000;
const MAX_529_RETRIES = 3;
export const BASE_DELAY_MS = 500;

// Headless deployments (console worker fleets, CI dispatch) hit the same
// transient 529 cascades interactive sessions do, but a hard fail after 3
// strikes converts a capacity blip into a failed task — reference agents
// ride the same blip out with ~10 attempts. FUSION_CODE_MAX_529_RETRIES lets an
// operator raise the budget for foreground/headless sources (capped at
// DEFAULT_MAX_RETRIES so a stuck gateway still terminates the turn);
// default stays 3 for interactive REPL use. Background sources keep bailing
// immediately — the anti-amplification rationale is unchanged.
// True when the configured inference endpoint is a loopback address — a
// local gateway or engine (fusion-mlx, fusion-gateway, any 127.0.0.1:port
// base URL regardless of provider classification). Loopback 529s/blips are
// self-healing capacity noise; remote clouds are real capacity signals.
function isLoopbackEndpoint(): boolean {
	const urls = [
		process.env.FUSION_BASE_URL,
		process.env.FUSION_GATEWAY_URL,
		process.env.FUSION_MLX_BASE_URL,
		process.env.OPENAI_BASE_URL,
	];
	for (const url of urls) {
		if (!url) continue;
		try {
			const host = new URL(url).hostname;
			if (
				host === "localhost" ||
				host === "::1" ||
				host === "[::1]" ||
				host.endsWith(".localhost") ||
				/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
			) {
				return true;
			}
		} catch {
			// Not a parseable URL — ignore this candidate.
		}
	}
	return false;
}

export function getMax529Retries(): number {
	const raw = parseInt(process.env.FUSION_CODE_MAX_529_RETRIES ?? "", 10);
	if (!Number.isFinite(raw) || raw < 1) {
		// Local targets (fusion-mlx provider or any loopback base URL): 529s
		// are capacity blips (model load, concurrent local sessions, local
		// gateway fronting a busy upstream) that recover in seconds. A hard
		// fail after 3 strikes converts a blip into a dead turn, so local
		// deployments get the full 10-attempt budget without an env knob.
		// Cloud 529s are real upstream capacity — keep the conservative 3.
		if (isFusionMlxProvider() || isLoopbackEndpoint()) {
			return DEFAULT_MAX_RETRIES;
		}
		return MAX_529_RETRIES;
	}
	return Math.min(raw, DEFAULT_MAX_RETRIES);
}

// Foreground query sources where the user IS blocking on the result — these
// retry on 529. Everything else (summaries, titles, suggestions, classifiers)
// bails immediately: during a capacity cascade each retry is 3-10× gateway
// amplification, and the user never sees those fail anyway. New sources
// default to no-retry — add here only if the user is waiting on the result.
const FOREGROUND_529_RETRY_SOURCES = new Set<QuerySource>([
	"repl_main_thread",
	"repl_main_thread:outputStyle:custom",
	"repl_main_thread:outputStyle:Explanatory",
	"repl_main_thread:outputStyle:Learning",
	"sdk",
	"agent:custom",
	"agent:default",
	"agent:builtin",
	"compact",
	"hook_agent",
	"hook_prompt",
	"verification_agent",
	"side_question",
	// Security classifiers — must complete for auto-mode correctness.
	// yoloClassifier.ts uses 'auto_mode' (not 'yolo_classifier' — that's
	// type-only). bash_classifier is ant-only; feature-gate so the string
	// tree-shakes out of external builds (excluded-strings.txt).
	"auto_mode",
	...(feature("BASH_CLASSIFIER") ? (["bash_classifier"] as const) : []),
]);

function shouldRetry529(querySource: QuerySource | undefined): boolean {
	// undefined → retry (conservative for untagged call paths)
	return (
		querySource === undefined || FOREGROUND_529_RETRY_SOURCES.has(querySource)
	);
}

// FUSION_CODE_UNATTENDED_RETRY: for unattended sessions (ant-only). Retries 429/529
// indefinitely with higher backoff and periodic keep-alive yields so the host
// environment does not mark the session idle mid-wait.
// TODO(ANT-344): the keep-alive via SystemAPIErrorMessage yields is a stopgap
// until there's a dedicated keep-alive channel.
const PERSISTENT_MAX_BACKOFF_MS = 5 * 60 * 1000;
const PERSISTENT_RESET_CAP_MS = 6 * 60 * 60 * 1000;
// P1-20: persistent mode clamps `attempt` at maxRetries so the for-loop
// condition `attempt <= maxRetries + 1` is always true and there is no
// wall-clock ceiling — a 429 storm loops forever on a 5-min backoff. Cap
// the total persistent retry window so a stuck gateway cannot pin the turn
// until the user ESCs. Override via env for long-running batch jobs.
const PERSISTENT_MAX_DURATION_MS = Number.isFinite(
	parseInt(process.env.FUSION_CODE_PERSISTENT_MAX_DURATION_MS ?? "", 10),
)
	? parseInt(process.env.FUSION_CODE_PERSISTENT_MAX_DURATION_MS ?? "", 10)
	: 24 * 60 * 60 * 1000; // 24h
const HEARTBEAT_INTERVAL_MS = 30_000;

function isPersistentRetryEnabled(): boolean {
	return feature("UNATTENDED_RETRY")
		? isEnvTruthy(process.env.FUSION_CODE_UNATTENDED_RETRY)
		: false;
}

function isTransientCapacityError(error: unknown): boolean {
	return is529Error(error) || (isApiErrorLike(error) && error.status === 429);
}

function isStaleConnectionError(error: unknown): boolean {
	if (!isConnectionErrorLike(error)) {
		return false;
	}
	const details = extractConnectionErrorDetails(error);
	return details?.code === "ECONNRESET" || details?.code === "EPIPE";
}

export interface RetryContext {
	maxTokensOverride?: number;
	model: string;
	thinkingConfig: ThinkingConfig;
	fastMode?: boolean;
}

interface RetryOptions {
	maxRetries?: number;
	model: string;
	fallbackModel?: string;
	thinkingConfig: ThinkingConfig;
	fastMode?: boolean;
	signal?: AbortSignal;
	querySource?: QuerySource;
	/**
	 * Pre-seed the consecutive 529 counter. Used when this retry loop is a
	 * non-streaming fallback after a streaming 529 — the streaming 529 should
	 * count toward MAX_529_RETRIES so total 529s-before-fallback is consistent
	 * regardless of which request mode hit the overload.
	 */
	initialConsecutive529Errors?: number;
}

export class CannotRetryError extends Error {
	constructor(
		public readonly originalError: unknown,
		public readonly retryContext: RetryContext,
	) {
		const message = errorMessage(originalError);
		super(message);
		this.name = "RetryError";

		// Preserve the original stack trace if available
		if (originalError instanceof Error && originalError.stack) {
			this.stack = originalError.stack;
		}
	}
}

export class FallbackTriggeredError extends Error {
	constructor(
		public readonly originalModel: string,
		public readonly fallbackModel: string,
	) {
		super(`Model fallback triggered: ${originalModel} -> ${fallbackModel}`);
		this.name = "FallbackTriggeredError";
	}
}

export async function* withRetry<T>(
	getClient: () => Promise<LlmClient>,
	operation: (
		client: LlmClient,
		attempt: number,
		context: RetryContext,
	) => Promise<T>,
	options: RetryOptions,
): AsyncGenerator<SystemAPIErrorMessage, T> {
	const maxRetries = getMaxRetries(options);
	const retryContext: RetryContext = {
		model: options.model,
		thinkingConfig: options.thinkingConfig,
		...(isFastModeEnabled() && { fastMode: options.fastMode }),
	};
	let client: LlmClient | null = null;
	let consecutive529Errors = options.initialConsecutive529Errors ?? 0;
	let lastError: unknown;
	let persistentAttempt = 0;
	const startedAt = Date.now();
	// P1-20: persistent flag hoisted to function scope (set in the error
	// branch below) so the loop-top wall-clock cap can read it without a TDZ
	// reference to a const declared later in the loop body.
	let persistent = false;
	for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
		if (options.signal?.aborted) {
			throw abortError();
		}
		// P1-20: break the infinite persistent loop on a wall-clock cap.
		// Without this, persistent 429 retries never terminate (attempt is
		// clamped so the for-condition stays true). Bail loudly instead of
		// looping until ESC.
		if (
			persistent &&
			persistentAttempt > 0 &&
			Date.now() - startedAt > PERSISTENT_MAX_DURATION_MS
		) {
			logForDebugging(
				`withRetry: persistent retry exceeded ${PERSISTENT_MAX_DURATION_MS}ms wall-clock cap; giving up`,
			);
			throw new CannotRetryError(lastError, retryContext);
		}

		// Capture whether fast mode is active before this attempt
		// (fallback may change the state mid-loop)
		const wasFastModeActive = isFastModeEnabled()
			? retryContext.fastMode && !isFastModeCooldown()
			: false;

		try {
			// Get a fresh client instance on first attempt or after authentication errors
			// - 401 for first-party API authentication failures
			// - 403 "OAuth token has been revoked" (another process refreshed the token)
			// - Bedrock-specific auth errors (403 or CredentialsProviderError)
			// - Vertex-specific auth errors (credential refresh failures, 401)
			// - ECONNRESET/EPIPE: stale keep-alive socket; disable pooling and reconnect
			const isStaleConnection = isStaleConnectionError(lastError);
			if (
				isStaleConnection &&
				getFeatureValue_CACHED_MAY_BE_STALE(
					"fusion_disable_keepalive_on_econnreset",
					false,
				)
			) {
				logForDebugging(
					"Stale connection (ECONNRESET/EPIPE) — disabling keep-alive for retry",
				);
				disableKeepAlive();
			}

			if (
				client === null ||
				(isApiErrorLike(lastError) && lastError.status === 401) ||
				isOAuthTokenRevokedError(lastError) ||
				isBedrockAuthError(lastError) ||
				isVertexAuthError(lastError) ||
				isStaleConnection
			) {
				// On 401 "token expired" or 403 "token revoked", force a token refresh
				if (
					(isApiErrorLike(lastError) && lastError.status === 401) ||
					isOAuthTokenRevokedError(lastError)
				) {
					const failedAccessToken = getFusionAIOAuthTokens()?.accessToken;
					if (failedAccessToken) {
						await handleOAuth401Error(failedAccessToken);
					}
				}
				client = await getClient();
			}

			return await operation(client, attempt, retryContext);
		} catch (error) {
			lastError = error;
			logForDebugging(
				`API error (attempt ${attempt}/${maxRetries + 1}): ${isApiErrorLike(error) ? `${error.status} ${error.message}` : errorMessage(error)}`,
				{ level: "error" },
			);

			// Quota-exhausted 429s (e.g. gateway "daily token quota exceeded")
			// are not transient: the budget resets at midnight, not on backoff.
			// Retrying burns the whole 529 budget against a wall and then
			// surfaces the misleading "Repeated 529 Overloaded errors" label
			// (observed 2026-12-29: three canary sessions died that way). Fail
			// fast with the upstream message; a Retry-After directive still
			// gets honored by falling through to the normal retry path.
			if (
				isApiErrorLike(error) &&
				error.status === 429 &&
				getRetryAfterMs(error) === null &&
				/quota (exceeded|exhausted)/i.test(error.message ?? "")
			) {
				logEvent("fusion_api_quota_429_fail_fast", {
					query_source:
						options.querySource as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
				});
				throw new CannotRetryError(error, retryContext);
			}

			// Fast mode fallback: on 429/529, either wait and retry (short delays)
			// or fall back to standard speed (long delays) to avoid cache thrashing.
			// Skip in persistent mode: the short-retry path below loops with fast
			// mode still active, so its `continue` never reaches the attempt clamp
			// and the for-loop terminates. Persistent sessions want the chunked
			// keep-alive path instead of fast-mode cache-preservation anyway.
			if (
				wasFastModeActive &&
				!isPersistentRetryEnabled() &&
				isApiErrorLike(error) &&
				(error.status === 429 || is529Error(error))
			) {
				// If the 429 is specifically because extra usage (overage) is not
				// available, permanently disable fast mode with a specific message.
				const overageReason = error.headers?.get(
					"anthropic-ratelimit-unified-overage-disabled-reason",
				);
				if (overageReason !== null && overageReason !== undefined) {
					handleFastModeOverageRejection(overageReason);
					retryContext.fastMode = false;
					continue;
				}

				const retryAfterMs = getRetryAfterMs(error);
				if (retryAfterMs !== null && retryAfterMs < SHORT_RETRY_THRESHOLD_MS) {
					// Short retry-after: wait and retry with fast mode still active
					// to preserve prompt cache (same model name on retry).
					await sleep(retryAfterMs, options.signal, { abortError });
					continue;
				}
				// Long or unknown retry-after: enter cooldown (switches to standard
				// speed model), with a minimum floor to avoid flip-flopping.
				const cooldownMs = Math.max(
					retryAfterMs ?? DEFAULT_FAST_MODE_FALLBACK_HOLD_MS,
					MIN_COOLDOWN_MS,
				);
				const cooldownReason: CooldownReason = is529Error(error)
					? "overloaded"
					: "rate_limit";
				triggerFastModeCooldown(Date.now() + cooldownMs, cooldownReason);
				if (isFastModeEnabled()) {
					retryContext.fastMode = false;
				}
				continue;
			}

			// Fast mode fallback: if the API rejects the fast mode parameter
			// (e.g., org doesn't have fast mode enabled), permanently disable fast
			// mode and retry at standard speed.
			if (wasFastModeActive && isFastModeNotEnabledError(error)) {
				handleFastModeRejectedByAPI();
				retryContext.fastMode = false;
				continue;
			}

			// Non-foreground sources bail immediately on 529 — no retry amplification
			// during capacity cascades. User never sees these fail.
			if (is529Error(error) && !shouldRetry529(options.querySource)) {
				logEvent("fusion_api_529_background_dropped", {
					query_source:
						options.querySource as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
				});
				throw new CannotRetryError(error, retryContext);
			}

			// Track consecutive 529/429 errors — trigger fallback for all models with a fallback configured
			const isOverloadOrRateLimit =
				is529Error(error) || (isApiErrorLike(error) && error.status === 429);
			if (isOverloadOrRateLimit) {
				consecutive529Errors++;
				if (consecutive529Errors >= getMax529Retries()) {
					// Check if fallback model is specified
					if (options.fallbackModel) {
						logEvent("fusion_api_fallback_triggered", {
							original_model:
								options.model as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
							fallback_model:
								options.fallbackModel as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
							provider: getAPIProviderForStatsig(),
							error_status: (isApiErrorLike(error)
								? error.status
								: 529) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
						});

						// Throw special error to indicate fallback was triggered
						throw new FallbackTriggeredError(
							options.model,
							options.fallbackModel,
						);
					}

					if (
						process.env.USER_TYPE === "external" &&
						!process.env.IS_SANDBOX &&
						!isPersistentRetryEnabled()
					) {
						logEvent("fusion_api_custom_529_overloaded_error", {});
						throw new CannotRetryError(
							new Error(REPEATED_529_ERROR_MESSAGE),
							retryContext,
						);
					}
				}
			}

			// Only retry if the error indicates we should.
			// P1-20: reassign the hoisted flag (was const) so the next loop-top
			// wall-clock cap check sees persistent=true.
			persistent =
				isPersistentRetryEnabled() && isTransientCapacityError(error);
			if (attempt > maxRetries && !persistent) {
				throw new CannotRetryError(error, retryContext);
			}

			// AWS/GCP errors aren't always APIError, but can be retried
			const handledCloudAuthError =
				handleAwsCredentialError(error) || handleGcpCredentialError(error);
			if (!handledCloudAuthError) {
				// Raw transport errors (Bun fetch TypeError: connect failure /
				// mid-stream socket close) carry no status/requestID, so they fail
				// isApiErrorLike. They must reach shouldRetry via the
				// connection/timeout paths instead of being rejected here — a
				// single gateway TCP blip otherwise kills the session with zero
				// retries (observed 2026-12-30).
				const rawTransportError =
					error instanceof Error &&
					(isConnectionErrorLike(error) || isTimeoutErrorLike(error));
				if (
					rawTransportError
						? !shouldRetry(error as ApiErrorLike)
						: !isApiErrorLike(error) || !shouldRetry(error)
				) {
					throw new CannotRetryError(error, retryContext);
				}
			}

			// Handle max tokens context overflow errors by adjusting max_tokens for the next attempt
			// NOTE: With extended-context-window beta, this 400 error should not occur.
			// The API now returns 'model_context_window_exceeded' stop_reason instead.
			// Keeping for backward compatibility.
			if (isApiErrorLike(error)) {
				const overflowData = parseMaxTokensContextOverflowError(error);
				if (overflowData) {
					const { inputTokens, contextLimit } = overflowData;

					const safetyBuffer = 1000;
					const availableContext = Math.max(
						0,
						contextLimit - inputTokens - safetyBuffer,
					);
					if (availableContext < FLOOR_OUTPUT_TOKENS) {
						logError(
							new Error(
								`availableContext ${availableContext} is less than FLOOR_OUTPUT_TOKENS ${FLOOR_OUTPUT_TOKENS}`,
							),
						);
						throw error;
					}
					// Ensure we have enough tokens for thinking + at least 1 output token
					const minRequired =
						(retryContext.thinkingConfig.type === "enabled"
							? retryContext.thinkingConfig.budgetTokens
							: 0) + 1;
					const adjustedMaxTokens = Math.max(
						FLOOR_OUTPUT_TOKENS,
						availableContext,
						minRequired,
					);
					retryContext.maxTokensOverride = adjustedMaxTokens;

					logEvent("fusion_max_tokens_context_overflow_adjustment", {
						inputTokens,
						contextLimit,
						adjustedMaxTokens,
						attempt,
					});

					continue;
				}
			}

			// For other errors, proceed with normal retry logic
			// Get retry-after header if available
			const retryAfter = getRetryAfter(error);
			let delayMs: number;
			if (persistent && isApiErrorLike(error) && error.status === 429) {
				persistentAttempt++;
				// Window-based limits (e.g. 5hr Max/Pro) include a reset timestamp.
				// Wait until reset rather than polling every 5 min uselessly.
				const resetDelay = getRateLimitResetDelayMs(error);
				delayMs =
					resetDelay ??
					Math.min(
						getRetryDelay(
							persistentAttempt,
							retryAfter,
							PERSISTENT_MAX_BACKOFF_MS,
						),
						PERSISTENT_RESET_CAP_MS,
					);
			} else if (persistent) {
				persistentAttempt++;
				// Retry-After is a server directive and bypasses maxDelayMs inside
				// getRetryDelay (intentional — honoring it is correct). Cap at the
				// 6hr reset-cap here so a pathological header can't wait unbounded.
				delayMs = Math.min(
					getRetryDelay(
						persistentAttempt,
						retryAfter,
						PERSISTENT_MAX_BACKOFF_MS,
					),
					PERSISTENT_RESET_CAP_MS,
				);
			} else {
				delayMs = getRetryDelay(attempt, retryAfter);
			}

			// In persistent mode the for-loop `attempt` is clamped at maxRetries+1;
			// use persistentAttempt for telemetry/yields so they show the true count.
			const reportedAttempt = persistent ? persistentAttempt : attempt;
			logEvent("fusion_api_retry", {
				attempt: reportedAttempt,
				delayMs: delayMs,
				error: (isApiErrorLike(error)
					? error.message
					: errorMessage(
							error,
						)) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
				status: isApiErrorLike(error) ? error.status : undefined,
				provider: getAPIProviderForStatsig(),
			});

			if (persistent) {
				if (delayMs > 60_000) {
					logEvent("fusion_api_persistent_retry_wait", {
						status: isApiErrorLike(error) ? error.status : undefined,
						delayMs,
						attempt: reportedAttempt,
						provider: getAPIProviderForStatsig(),
					});
				}
				// Chunk long sleeps so the host sees periodic stdout activity and
				// does not mark the session idle. Each yield surfaces as
				// {type:'system', subtype:'api_retry'} on stdout via QueryEngine.
				let remaining = delayMs;
				while (remaining > 0) {
					if (options.signal?.aborted) throw abortError();
					if (isApiErrorLike(error)) {
						yield createSystemAPIErrorMessage(
							error as unknown as APIError,
							remaining,
							reportedAttempt,
							maxRetries,
						);
					}
					const chunk = Math.min(remaining, HEARTBEAT_INTERVAL_MS);
					await sleep(chunk, options.signal, { abortError });
					remaining -= chunk;
				}
				// Clamp so the for-loop never terminates. Backoff uses the separate
				// persistentAttempt counter which keeps growing to the 5-min cap.
				if (attempt >= maxRetries) attempt = maxRetries;
			} else {
				if (isApiErrorLike(error)) {
					yield createSystemAPIErrorMessage(
						error as unknown as APIError,
						delayMs,
						attempt,
						maxRetries,
					);
				}
				await sleep(delayMs, options.signal, { abortError });
			}
		}
	}

	throw new CannotRetryError(lastError, retryContext);
}

function getRetryAfter(error: unknown): string | null {
	return (
		((error as { headers?: { "retry-after"?: string } }).headers?.[
			"retry-after"
		] ||
			// eslint-disable-next-line eslint-plugin-n/no-unsupported-features/node-builtins
			(error as { headers?: Headers })?.headers?.get?.("retry-after")) ??
		null
	);
}

export function getRetryDelay(
	attempt: number,
	retryAfterHeader?: string | null,
	maxDelayMs = 32000,
): number {
	if (retryAfterHeader) {
		const seconds = parseInt(retryAfterHeader, 10);
		if (!Number.isNaN(seconds)) {
			// P1-21: a gateway can send retry-after:3600 (1h). With
			// maxRetries=10 that blocks the turn for 10h. Cap the honored
			// sleep at the configured max delay so a hostile/misconfigured
			// retry-after header cannot stall the session indefinitely.
			return Math.min(seconds * 1000, maxDelayMs);
		}
	}

	const baseDelay = Math.min(BASE_DELAY_MS * 2 ** (attempt - 1), maxDelayMs);
	const jitter = Math.random() * 0.25 * baseDelay;
	return baseDelay + jitter;
}

export function parseMaxTokensContextOverflowError(error: ApiErrorLike):
	| {
			inputTokens: number;
			maxTokens: number;
			contextLimit: number;
	  }
	| undefined {
	if (error.status !== 400 || !error.message) {
		return undefined;
	}

	if (
		!error.message.includes(
			"input length and `max_tokens` exceed context limit",
		)
	) {
		return undefined;
	}

	// Example format: "input length and `max_tokens` exceed context limit: 188059 + 20000 > 200000"
	const regex =
		/input length and `max_tokens` exceed context limit: (\d+) \+ (\d+) > (\d+)/;
	const match = error.message.match(regex);

	if (match?.length !== 4) {
		return undefined;
	}

	if (!match[1] || !match[2] || !match[3]) {
		logError(
			new Error(
				"Unable to parse max_tokens from max_tokens exceed context limit error message",
			),
		);
		return undefined;
	}
	const inputTokens = parseInt(match[1], 10);
	const maxTokens = parseInt(match[2], 10);
	const contextLimit = parseInt(match[3], 10);

	if (
		Number.isNaN(inputTokens) ||
		Number.isNaN(maxTokens) ||
		Number.isNaN(contextLimit)
	) {
		return undefined;
	}

	return { inputTokens, maxTokens, contextLimit };
}

// TODO: Replace with a response header check once the API adds a dedicated
// header for fast-mode rejection (e.g., x-fast-mode-rejected). String-matching
// the error message is fragile and will break if the API wording changes.
function isFastModeNotEnabledError(error: unknown): boolean {
	if (!isApiErrorLike(error)) {
		return false;
	}
	return (
		error.status === 400 &&
		(error.message?.includes("Fast mode is not enabled") ?? false)
	);
}

export function is529Error(error: unknown): boolean {
	if (!isApiErrorLike(error)) {
		return false;
	}

	// Check for 529 status code or overloaded error in message
	return (
		error.status === 529 ||
		// See below: the SDK sometimes fails to properly pass the 529 status code during streaming
		(error.message?.includes('"type":"overloaded_error"') ?? false)
	);
}

function isOAuthTokenRevokedError(error: unknown): boolean {
	return (
		isApiErrorLike(error) &&
		error.status === 403 &&
		(error.message?.includes("OAuth token has been revoked") ?? false)
	);
}

function isBedrockAuthError(_error: unknown): boolean {
	return false;
}

/**
 * Clear AWS auth caches if appropriate.
 * @returns true if action was taken.
 */
function handleAwsCredentialError(_error: unknown): boolean {
	return false;
}

// google-auth-library throws plain Error (no typed name like AWS's
// CredentialsProviderError). Match common SDK-level credential-failure messages.
// isGoogleAuthLibraryCredentialError removed (unused)

function isVertexAuthError(_error: unknown): boolean {
	return false;
}

/**
 * Clear GCP auth caches if appropriate.
 * @returns true if action was taken.
 */
function handleGcpCredentialError(_error: unknown): boolean {
	return false;
}

// Exported for regression tests: the status-less-timeout branch must
// stay reachable (a plain "The operation timed out." Error with no HTTP
// status has to remain retryable).
export function shouldRetry(error: ApiErrorLike): boolean {
	// Persistent mode: 429/529 always retryable, bypass subscriber gates and
	// x-should-retry header.
	if (isPersistentRetryEnabled() && isTransientCapacityError(error)) {
		return true;
	}

	// CCR mode: auth is via infrastructure-provided JWTs, so a 401/403 is a
	// transient blip (auth service flap, network hiccup) rather than bad
	// credentials. Bypass x-should-retry:false — the server assumes we'd retry
	// the same bad key, but our key is fine.
	if (
		isEnvTruthy(process.env.FUSION_CODE_REMOTE) &&
		(error.status === 401 || error.status === 403)
	) {
		return true;
	}

	// Check for overloaded errors first by examining the message content
	// The SDK sometimes fails to properly pass the 529 status code during streaming,
	// so we need to check the error message directly
	if (error.message?.includes('"type":"overloaded_error"')) {
		return true;
	}

	// Check for max tokens context overflow errors that we can handle
	if (parseMaxTokensContextOverflowError(error)) {
		return true;
	}

	// Note this is not a standard header.
	const shouldRetryHeader = error.headers?.get("x-should-retry");

	// If the server explicitly says whether or not to retry, obey.
	// For Max and Pro users, should-retry is true, but in several hours, so we shouldn't.
	// Enterprise users can retry because they typically use PAYG instead of rate limits.
	if (
		shouldRetryHeader === "true" &&
		(!isFusionAISubscriber() || isEnterpriseSubscriber())
	) {
		return true;
	}

	// Ants can ignore x-should-retry: false for 5xx server errors only.
	// For other status codes (401, 403, 400, 429, etc.), respect the header.
	if (shouldRetryHeader === "false") {
		const is5xxError = error.status !== undefined && error.status >= 500;
		if (!(process.env.USER_TYPE === "ant" && is5xxError)) {
			return false;
		}
	}

	if (isConnectionErrorLike(error)) {
		return true;
	}

	// Status-less transport timeouts (local fetch aborts surface as a plain
	// Error "The operation timed out." with no HTTP status) must stay
	// retryable: they are the most transient error class, and refusing them
	// killed the agent session on the first stalled engine response
	// (observed 2026-11-27: bench task died at retry attempt 1/11 because
	// the status-less timeout fell through to the `!error.status` gate).
	// Only fires when no HTTP status is present — status-carrying errors
	// keep their existing rules below (408/409/5xx).
	if (!error.status && isTimeoutErrorLike(error)) {
		return true;
	}

	if (!error.status) return false;

	// Retry on request timeouts.
	if (error.status === 408) return true;

	// Retry on lock timeouts.
	if (error.status === 409) return true;

	// Retry on rate limits, but not for FusionAI Subscription users
	// Enterprise users can retry because they typically use PAYG instead of rate limits
	if (error.status === 429) {
		return !isFusionAISubscriber() || isEnterpriseSubscriber();
	}

	// Clear API key cache on 401 and allow retry.
	// OAuth token handling is done in the main retry loop via handleOAuth401Error.
	// Fusion-MLX 401 is a config error (missing client key), not a transient auth issue.
	if (error.status === 401) {
		if (getAPIProvider() === "fusionMlx") return false;
		clearApiKeyHelperCache();
		return true;
	}

	// Retry on 403 "token revoked" (same refresh logic as 401, see above)
	if (isOAuthTokenRevokedError(error)) {
		return true;
	}

	// audit 2.2.1 (CRITICAL): MLX deterministic errors are not retried. 5xx
	// should be retryable, but MLX returns OOM / context overflow /
	// model_not_found / disk-full as 500 (body carries deterministic signals);
	// retrying always reproduces them -> self-inflicted DoS against a shared
	// MLX service. This check takes priority over the 5xx fallback: match the
	// message against deterministic signal strings -> no retry. Paths without
	// a status (fetch throw) go through isConnectionErrorLike.
	if (error.message && isDeterministicError(error.message)) {
		logForDebugging(
			`[withRetry] non-retryable deterministic error (status=${error.status}): ${error.message.slice(0, 120)}`,
		);
		return false;
	}

	// Retry internal errors.
	if (error.status && error.status >= 500) return true;

	return false;
}

export function getDefaultMaxRetries(): number {
	if (process.env.FUSION_CODE_MAX_RETRIES) {
		// P1-1: bare parseInt -> NaN when the env var is non-numeric. NaN
		// makes `attempt <= NaN + 1` always false, so retries silently
		// become zero and transient 429/timeout errors never retry. Guard
		// with isFinite and fall back to the default.
		const raw = parseInt(process.env.FUSION_CODE_MAX_RETRIES, 10);
		if (Number.isFinite(raw) && raw >= 0) {
			return raw;
		}
		logForDebugging(
			`withRetry: ignoring invalid FUSION_CODE_MAX_RETRIES="${process.env.FUSION_CODE_MAX_RETRIES}", using default ${DEFAULT_MAX_RETRIES}`,
		);
	}
	return DEFAULT_MAX_RETRIES;
}
function getMaxRetries(options: RetryOptions): number {
	return options.maxRetries ?? getDefaultMaxRetries();
}

const DEFAULT_FAST_MODE_FALLBACK_HOLD_MS = 30 * 60 * 1000; // 30 minutes
const SHORT_RETRY_THRESHOLD_MS = 20 * 1000; // 20 seconds
const MIN_COOLDOWN_MS = 10 * 60 * 1000; // 10 minutes

function getRetryAfterMs(error: ApiErrorLike): number | null {
	const retryAfter = getRetryAfter(error);
	if (retryAfter) {
		const seconds = parseInt(retryAfter, 10);
		if (!Number.isNaN(seconds)) {
			return seconds * 1000;
		}
	}
	return null;
}

function getRateLimitResetDelayMs(error: ApiErrorLike): number | null {
	const resetHeader = error.headers?.get?.("anthropic-ratelimit-unified-reset");
	if (!resetHeader) return null;
	const resetUnixSec = Number(resetHeader);
	if (!Number.isFinite(resetUnixSec)) return null;
	const delayMs = resetUnixSec * 1000 - Date.now();
	if (delayMs <= 0) return null;
	return Math.min(delayMs, PERSISTENT_RESET_CAP_MS);
}
