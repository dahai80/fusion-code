import { getFeatureValue_CACHED_MAY_BE_STALE } from "../services/analytics/index.js";

/**
 * Whether inference-config commands (/model, /fast, /effort) should execute
 * immediately (during a running query) rather than waiting for the current
 * turn to finish.
 *
 * Enabled by default: these commands only change config for future turns, so
 * applying them mid-query is safe and the user expects the picker to open
 * while a turn is running.
 */
export function shouldInferenceConfigCommandBeImmediate(): boolean {
	return (
		process.env.USER_TYPE === "ant" ||
		getFeatureValue_CACHED_MAY_BE_STALE("fusion_immediate_model_command", true)
	);
}
