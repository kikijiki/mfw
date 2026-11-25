import { createContext, useContext } from "react";

/**
 * How the plan hands "ask about this" to the conversation. The lead's side
 * provides it once it can take an about-chip; until then there is no provider,
 * `ask` is absent, and the plan shows no "Ask about this" button rather than a
 * dead one. The value is a node ref (`task:<id>`), the grammar `chatAsk.about`
 * takes.
 */
export interface Pointing {
	ask?: ((ref: string) => void) | undefined;
}

export const PointingContext = createContext<Pointing>({});

export function usePointing(): Pointing {
	return useContext(PointingContext);
}
