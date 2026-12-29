/**
 * Query loop transition types.
 *
 * Terminal — final return value of the query generator (loop-exit reasons).
 * Continue — signal that the query loop should re-iterate (transition reasons).
 */

export type Terminal =
	| { reason: "completed" }
	| { reason: "blocking_limit" }
	| { reason: "mlx_memory_limit" }
	| { reason: "image_error" }
	| { reason: "model_error"; error: unknown }
	| { reason: "aborted_streaming" }
	| { reason: "aborted_tools" }
	| { reason: "hook_stopped" }
	| { reason: "prompt_too_long" }
	| { reason: "api_error" }
	| { reason: "stop_hook_prevented" }
	| { reason: "unverified" }
	| { reason: "max_turns"; turnCount: number }
	| { reason: "tool_error_loop"; turnCount: number }
	| { reason: "max_duration"; turnCount: number };

export type Continue =
	| { reason: "next_turn" }
	| { reason: "collapse_drain_retry"; committed: number }
	| { reason: "reactive_compact_retry" }
	| { reason: "ptl_autocompact_retry" }
	| { reason: "max_output_tokens_escalate" }
	| { reason: "max_output_tokens_recovery"; attempt: number }
	| { reason: "stop_hook_blocking" }
	| { reason: "tool_call_text_recovery"; attempt: number }
	| { reason: "verify_before_report"; attempt: number }
	| { reason: "token_budget_continuation" };
