import { createContext, useContext } from "react";

/**
 * How the plan and the conversation point at each other. The desk shell
 * provides it once, above both the lead's side and the screen
 * (`desk/lead/PointingProvider.tsx`); everything here is a node ref
 * (`task:<id>`, the grammar `chatAsk.about` takes), never a title or an id of
 * the client's own.
 *
 *  - `ask(ref)` sets the about-chip in the input ("Ask about this"). Absent
 *    where nothing can take an about-chip (the room), so no dead button shows;
 *  - `hovered` / `hover`: the ref under the pointer (or focus), on either
 *    side. A phrase in an answer and the plan node it names both light up;
 *  - `sketch`: a ref to draw the circle round (a new answer cites it, or the
 *    owner opened a phrase). `n` is raised each time so the same ref can be
 *    drawn again;
 *  - `focus`: the owner opened a phrase that names a node the plan draws: the
 *    plan opens that node's peek. It expires, so a node that shows up long
 *    after never opens by surprise;
 *  - `report`: the plan says which nodes it draws and whether a peek is open,
 *    which the screen-turn rule reads (nothing is turned for what is already
 *    on the screen, or under a peek).
 */
export interface Pointing {
	ask?: ((ref: string) => void) | undefined;
	/** What the next question is about, shown as a chip in the input. */
	about: string | null;
	clearAbout: () => void;
	hovered: string | null;
	hover: (ref: string | null) => void;
	sketch: { ref: string; n: number } | null;
	focus: { ref: string; n: number; at: number } | null;
	/** The owner opened a phrase link: show the node (peek on the plan, else its screen). */
	open: (ref: string) => void;
	report: (view: { drawn: ReadonlySet<string> | null; peek: boolean }) => void;
}

const none = () => {};

export const NO_POINTING: Pointing = {
	about: null,
	clearAbout: none,
	hovered: null,
	hover: none,
	sketch: null,
	focus: null,
	open: none,
	report: none,
};

export const PointingContext = createContext<Pointing>(NO_POINTING);

export function usePointing(): Pointing {
	return useContext(PointingContext);
}

/** How long an opened phrase waits for the plan to draw its node. */
export const FOCUS_TTL_MS = 6_000;

/** The ref of a plan card. */
export const taskRefOf = (id: string): string => `task:${id}`;
