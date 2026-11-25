import { createContext } from "react";

/**
 * The element in the screen's head that a screen may fill with its own kicker
 * and title (the plan puts "The plan · what matters now" and the goal there).
 * Null until the shell has mounted it, and for a screen rendered on its own: a
 * screen then draws its head inline.
 */
export const ScreenHeadSlot = createContext<HTMLElement | null>(null);
