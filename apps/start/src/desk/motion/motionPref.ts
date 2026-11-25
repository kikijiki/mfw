/**
 * The motion preference: the OS setting, plus the Settings override.
 *
 * Settings offers "Motion: System / Calm / Full". It is stored per device and
 * painted as `data-motion="reduce" | "full"` on <html> (absent = System). The
 * CSS reads both the media query and that attribute, so a first paint is right
 * before any script runs. This file is pure: the hook is `useReducedMotion.ts`.
 */

export const MOTION_CHOICES = ["system", "reduce", "full"] as const;
export type MotionChoice = (typeof MOTION_CHOICES)[number];

export const MOTION_LABEL: Record<MotionChoice, string> = {
	system: "System",
	reduce: "Calm",
	full: "Full",
};

export const MOTION_KEY = "mfw:v1:motion";

export function parseMotionChoice(raw: unknown): MotionChoice | null {
	return MOTION_CHOICES.includes(raw as MotionChoice)
		? (raw as MotionChoice)
		: null;
}

/** An explicit choice wins over the OS; System follows it. */
export function resolveReduced(
	choice: MotionChoice,
	osReduces: boolean,
): boolean {
	if (choice === "reduce") return true;
	if (choice === "full") return false;
	return osReduces;
}

/** `data-motion` on <html>: the System choice leaves it off. */
export function motionAttribute(
	choice: MotionChoice,
): "reduce" | "full" | null {
	return choice === "system" ? null : choice;
}
