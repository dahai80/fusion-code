// LlmCapability seam (ar-plan PR #3, S1.a).
// Provider-neutral capability interface — centralizes per-model/provider
// capability facts so consumers can read ctx.llm.supportsX() instead of
// scattering provider-if branches. Old provider-if paths stay intact
// (ctx-optional fallback = byte-identical); this seam is the future home.
import { logForDebugging } from "../../utils/debug.js";
import { getCanonicalName } from "../../utils/model/model.js";
import type { APIProvider } from "../../utils/model/providers.js";
import { getAPIProvider } from "../../utils/model/providers.js";
import type { MlxModelCapabilities } from "../api/fusion-mlx-adapter.js";
import { getMlxModelCapabilities } from "../api/fusion-mlx-adapter.js";

export interface LlmCapability {
	readonly provider: APIProvider;
	readonly modelId: string;
	supportsStreaming(): boolean;
	supportsVision(): boolean;
	supportsToolCalling(): boolean;
	supportsStructuredOutput(): boolean;
	supportsThinking(): boolean;
	supportsISP(): boolean;
	supportsContextManagement(): boolean;
	maxInputTokens(): number;
	maxOutputTokens(): number;
}

// Conservative defaults for unknown model ids (arch-ecosystem appendix A.4):
// do not pre-judge unknown ids. Stream + tool-calling on (most instruct models
// support them), vision + structured off (require explicit opt-in signal).
const DEFAULT_MAX_INPUT = 200_000;
const DEFAULT_MAX_OUTPUT = 8_192;

// FirstParty (Anthropic API) capability by canonical model id.
// Mirrors getModelMaxOutputTokens() static table + modelSupports*() logic in
// betas.ts/thinking.ts. Tool calling + streaming assumed on for all 1P models.
const FIRSTPARTY_MAX_OUTPUT: Record<string, number> = {
	"opus-4-6": 128_000,
	"sonnet-4-6": 128_000,
	"opus-4-5": 64_000,
	"sonnet-4": 64_000,
	"haiku-4": 64_000,
	"opus-4-1": 32_000,
	"opus-4": 32_000,
	"claude-3-opus": 4_096,
	"claude-3-sonnet": 8_192,
	"claude-3-haiku": 4_096,
	"3-5-sonnet": 8_192,
	"3-5-haiku": 8_192,
	"3-7-sonnet": 64_000,
};

// Semantic model-id detection (de-branding #419): replaces hardcoded substring
// heuristics with structured family/generation parsing. Canonical forms:
// "claude-3-opus" / "claude-3-5-sonnet" (gen-3 scheme) and
// "claude-opus-4-6" / "claude-sonnet-4" (gen-4 scheme). Either way the first
// numeric segment is the major generation and the second (if present) the minor.
interface ParsedModelId {
	family: "opus" | "sonnet" | "haiku" | null;
	major: number | null;
	minor: number | null;
}

const MODEL_FAMILIES = ["opus", "sonnet", "haiku"] as const;

function parseModelId(canonical: string): ParsedModelId {
	const lower = canonical.toLowerCase();
	let family: ParsedModelId["family"] = null;
	for (const f of MODEL_FAMILIES) {
		if (lower.includes(f)) {
			family = f;
			break;
		}
	}
	const numbers = [...lower.matchAll(/(?:^|-)(\d+)(?=$|-)/g)].map((m) =>
		Number.parseInt(m[1] ?? "0", 10),
	);
	const major = numbers[0] ?? null;
	const minor = numbers[1] ?? null;
	return { family, major, minor };
}

// Model version as a comparable number (e.g. 4-5 -> 4.5); null when unparsable.
function modelVersion(parsed: ParsedModelId): number | null {
	if (parsed.major === null) return null;
	return parsed.major + (parsed.minor ?? 0) / 10;
}

// Legacy-generation claude models (3.x) lack thinking/ISP/context-management.
// Unknown families (third-party ids behind a proxy) are treated as modern.
function isLegacyGeneration(parsed: ParsedModelId): boolean {
	return parsed.family !== null && parsed.major !== null && parsed.major < 4;
}

function firstPartySupportsStructuredOutput(canonical: string): boolean {
	const parsed = parseModelId(canonical);
	const version = modelVersion(parsed);
	return parsed.family !== null && version !== null && version >= 4.1;
}

export class MlxCapabilityProvider implements LlmCapability {
	readonly provider: APIProvider = "fusionMlx";
	readonly modelId: string;
	private readonly caps: MlxModelCapabilities;

	constructor(modelId: string, caps: MlxModelCapabilities) {
		this.modelId = modelId;
		this.caps = caps;
	}

	static async create(modelId: string): Promise<MlxCapabilityProvider> {
		const caps = await getMlxModelCapabilities(modelId);
		logForDebugging(
			`[ctx.llm] MlxCapabilityProvider for ${modelId}: toolCalling=${caps.supportsToolCalling} vision=${caps.supportsVision} structured=${caps.supportsStructuredOutput}`,
		);
		return new MlxCapabilityProvider(modelId, caps);
	}

	supportsStreaming(): boolean {
		return this.caps.supportsStreaming;
	}
	supportsVision(): boolean {
		return this.caps.supportsVision;
	}
	supportsToolCalling(): boolean {
		return this.caps.supportsToolCalling;
	}
	supportsStructuredOutput(): boolean {
		return this.caps.supportsStructuredOutput;
	}
	supportsThinking(): boolean {
		// MLX model names don't match sonnet-4/opus-4 → old path returns false.
		// Local models lack the thinking protocol; keep parity.
		return false;
	}
	supportsISP(): boolean {
		// Local models do not expose the interleaved-thinking protocol.
		return false;
	}
	supportsContextManagement(): boolean {
		// Local models do not expose the server-side context-management API.
		return false;
	}
	maxInputTokens(): number {
		return this.caps.maxContextTokens;
	}
	maxOutputTokens(): number {
		return this.caps.maxOutputTokens;
	}
}

export class FirstPartyCapabilityProvider implements LlmCapability {
	readonly provider: APIProvider = "firstParty";
	readonly modelId: string;
	private readonly canonical: string;

	constructor(modelId: string) {
		this.modelId = modelId;
		this.canonical = getCanonicalName(modelId);
	}

	supportsStreaming(): boolean {
		return true;
	}
	supportsVision(): boolean {
		// Current-generation models support image input. No consumer migrated
		// yet; this is a forward-looking fact for the ctx.fs/vision seam (PR #4+).
		return true;
	}
	supportsToolCalling(): boolean {
		return true;
	}
	supportsStructuredOutput(): boolean {
		return firstPartySupportsStructuredOutput(this.canonical);
	}
	supportsThinking(): boolean {
		// Mirrors modelSupportsThinking() 1P branch: all non-legacy models.
		return !isLegacyGeneration(parseModelId(this.canonical));
	}
	supportsISP(): boolean {
		// Mirrors modelSupportsISP() 1P branch: all non-legacy models.
		return !isLegacyGeneration(parseModelId(this.canonical));
	}
	supportsContextManagement(): boolean {
		// Mirrors modelSupportsContextManagement() 1P branch: all non-legacy.
		return !isLegacyGeneration(parseModelId(this.canonical));
	}
	maxInputTokens(): number {
		return DEFAULT_MAX_INPUT;
	}
	maxOutputTokens(): number {
		for (const key of Object.keys(FIRSTPARTY_MAX_OUTPUT)) {
			if (this.canonical.includes(key)) {
				const value = FIRSTPARTY_MAX_OUTPUT[key];
				if (value !== undefined) return value;
			}
		}
		return DEFAULT_MAX_OUTPUT;
	}
}

export class GatewayCapabilityProvider implements LlmCapability {
	readonly provider: APIProvider;
	readonly modelId: string;
	private readonly canonical: string;

	constructor(modelId: string, provider: APIProvider) {
		this.modelId = modelId;
		this.provider = provider;
		this.canonical = getCanonicalName(modelId);
	}

	supportsStreaming(): boolean {
		return true;
	}
	supportsVision(): boolean {
		return false;
	}
	supportsToolCalling(): boolean {
		return true;
	}
	supportsStructuredOutput(): boolean {
		// Structured outputs only firstParty/foundry per modelSupportsStructuredOutputs.
		return this.provider === "foundry";
	}
	supportsThinking(): boolean {
		// Foundry mirrors 1P (all non-legacy). Bedrock/Vertex/OpenAI: current-gen
		// sonnet/opus per modelSupportsThinking() 3P branch.
		if (this.provider === "foundry") {
			return !isLegacyGeneration(parseModelId(this.canonical));
		}
		const parsed = parseModelId(this.canonical);
		return (
			(parsed.family === "sonnet" || parsed.family === "opus") &&
			parsed.major !== null &&
			parsed.major >= 4
		);
	}
	supportsISP(): boolean {
		// Foundry mirrors 1P (all non-legacy). Bedrock/Vertex/OpenAI:
		// current-gen sonnet/opus per modelSupportsISP() 3P branch.
		if (this.provider === "foundry") {
			return !isLegacyGeneration(parseModelId(this.canonical));
		}
		const parsed = parseModelId(this.canonical);
		return (
			(parsed.family === "sonnet" || parsed.family === "opus") &&
			parsed.major !== null &&
			parsed.major >= 4
		);
	}
	supportsContextManagement(): boolean {
		// Foundry mirrors 1P. Bedrock/Vertex/OpenAI: +haiku per
		// modelSupportsContextManagement() 3P branch.
		if (this.provider === "foundry") {
			return !isLegacyGeneration(parseModelId(this.canonical));
		}
		const parsed = parseModelId(this.canonical);
		return (
			parsed.family !== null && parsed.major !== null && parsed.major >= 4
		);
	}
	maxInputTokens(): number {
		return DEFAULT_MAX_INPUT;
	}
	maxOutputTokens(): number {
		return DEFAULT_MAX_OUTPUT;
	}
}

// Factory: resolve provider from env + model, build the right LlmCapability.
// Only the MLX branch is memoized per modelId: its capability resolution
// probes the local model server (async). firstParty/gateway constructors are
// sync and cheap, and provider resolution is env-dependent — caching those
// would freeze a stale provider across env changes (tests, runtime flips).
const mlxCapabilityCache = new Map<string, Promise<LlmCapability>>();

export function createLlmCapability(
	modelId: string,
): Promise<LlmCapability> {
	if (getAPIProvider(modelId) !== "fusionMlx") {
		return createLlmCapabilityUncached(modelId);
	}
	const cached = mlxCapabilityCache.get(modelId);
	if (cached) return cached;
	const p = createLlmCapabilityUncached(modelId);
	mlxCapabilityCache.set(modelId, p);
	return p;
}

async function createLlmCapabilityUncached(
	modelId: string,
): Promise<LlmCapability> {
	const provider = getAPIProvider(modelId);
	switch (provider) {
		case "fusionMlx":
			return MlxCapabilityProvider.create(modelId);
		case "firstParty":
			return new FirstPartyCapabilityProvider(modelId);
		case "foundry":
		case "bedrock":
		case "vertex":
		case "openai":
			return new GatewayCapabilityProvider(modelId, provider);
	}
}
