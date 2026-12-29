// Gateway daily-token-quota 429s are not transient: budget resets at midnight,
// not on backoff. Retrying burns the whole 529 budget against a wall and then
// surfaces the misleading "Repeated 529 Overloaded errors" label. These tests
// pin the fail-fast behavior: quota 429s surface the upstream message on the
// first attempt; genuine rate-limit 429s (with Retry-After) still retry.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { CannotRetryError, withRetry } from "../../services/api/withRetry.js";

// withRetry's retry decision consults isFusionAISubscriber(), which throws
// without a client key in the environment. Pin a key for determinism.
const PREV_CLIENT_KEY = process.env.FUSION_CLIENT_KEY;
beforeEach(() => {
	process.env.FUSION_CLIENT_KEY = "test-key";
});
afterEach(() => {
	if (PREV_CLIENT_KEY === undefined) delete process.env.FUSION_CLIENT_KEY;
	else process.env.FUSION_CLIENT_KEY = PREV_CLIENT_KEY;
});

type RetryOptions = Parameters<typeof withRetry>[2];

function make429(message: string, retryAfter?: string): Error {
	const e = new Error(message) as Error & {
		status: number;
		headers: { get(name: string): string | null };
	};
	e.status = 429;
	e.headers = {
		get: (name: string) =>
			name === "retry-after" ? (retryAfter ?? null) : null,
	};
	return e;
}

const QUOTA_MESSAGE =
	'429 Too Many Requests: {"detail":"daily token quota exceeded","quota":{"budget":100000,"estimate":32782,"used":183795}}';

async function runUntilThrows(
	operation: () => Promise<string>,
	options: Partial<RetryOptions> & { maxRetries?: number },
): Promise<{ error: unknown; attempts: number }> {
	let attempts = 0;
	const gen = withRetry(
		async () => ({}) as never,
		async () => {
			attempts++;
			return operation();
		},
		{
			model: "glm-5.3-flash",
			maxRetries: 10,
			...options,
		} as RetryOptions,
	);
	let error: unknown;
	try {
		for await (const _ of gen) {
			// drain yielded retry notices
		}
	} catch (e) {
		error = e;
	}
	return { error, attempts };
}

describe("withRetry quota 429 fail-fast", () => {
	test("quota-exhausted 429 throws on first attempt with upstream message", async () => {
		const { error, attempts } = await runUntilThrows(
			() => {
				throw make429(QUOTA_MESSAGE);
			},
			{ maxRetries: 10 },
		);
		expect(error).toBeInstanceOf(CannotRetryError);
		expect((error as Error).message).toContain("daily token quota exceeded");
		expect(attempts).toBe(1);
	});

	test("rate-limit 429 with Retry-After still retries", async () => {
		const { error, attempts } = await runUntilThrows(
			() => {
				throw make429("429 Too Many Requests: rate limited", "0");
			},
			{ maxRetries: 1 },
		);
		expect(error).toBeInstanceOf(CannotRetryError);
		expect(attempts).toBe(2);
	});

	test("quota 429 with Retry-After honors the directive and retries", async () => {
		const { attempts } = await runUntilThrows(
			() => {
				throw make429(QUOTA_MESSAGE, "0");
			},
			{ maxRetries: 1 },
		);
		expect(attempts).toBe(2);
	});
});
