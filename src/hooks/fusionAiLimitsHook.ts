import { useEffect, useState } from "react";
import {
	type FusionAILimits,
	currentLimits,
	statusListeners,
} from "../services/fusionAiLimits.js";

export function useFusionAiLimits(): FusionAILimits {
	const [limits, setLimits] = useState<FusionAILimits>({ ...currentLimits });

	useEffect(() => {
		const listener = (newLimits: FusionAILimits) => {
			setLimits({ ...newLimits });
		};
		statusListeners.add(listener);

		return () => {
			statusListeners.delete(listener);
		};
	}, []);

	return limits;
}
