// log: stub for TS2307 — peerSessions feature-gated module

export type InterAgentMessageResult = {
	ok: boolean;
	error?: string;
};

export async function postInterFusionMessage(
	_to: string,
	_message: unknown,
): Promise<InterAgentMessageResult> {
	// log: stub — no-op in non-internal builds
	return { ok: false, error: "peerSessions not available" };
}
