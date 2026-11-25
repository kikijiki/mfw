import { useCallback, useEffect, useState } from "react";
import {
	MOTION_KEY,
	type MotionChoice,
	motionAttribute,
	parseMotionChoice,
	resolveReduced,
} from "./motionPref";

const QUERY = "(prefers-reduced-motion: reduce)";
const CHANGE_EVENT = "mfw:motion-change";

function readStored(): MotionChoice {
	try {
		return (
			parseMotionChoice(window.localStorage.getItem(MOTION_KEY)) ?? "system"
		);
	} catch {
		return "system";
	}
}

function paint(choice: MotionChoice): void {
	const root = document.documentElement;
	const attr = motionAttribute(choice);
	if (attr === null) root.removeAttribute("data-motion");
	else root.setAttribute("data-motion", attr);
}

export interface MotionPreference {
	/** True when nothing should animate: the OS asks for it, or Settings does. */
	reduced: boolean;
	/** What the owner chose on this device. */
	choice: MotionChoice;
	setChoice: (choice: MotionChoice) => void;
}

/**
 * Reduced motion = the media query, overridden by the Settings choice.
 * SSR-safe: the server renders `reduced: false` and the CSS (which reads the
 * same two inputs) is what removes animation before any script runs.
 */
export function useMotionPreference(): MotionPreference {
	const [choice, setChoiceState] = useState<MotionChoice>("system");
	const [os, setOs] = useState(false);

	useEffect(() => {
		const stored = readStored();
		setChoiceState(stored);
		paint(stored);
		const mq = window.matchMedia(QUERY);
		setOs(mq.matches);
		const onOs = (e: MediaQueryListEvent) => setOs(e.matches);
		const onChoice = (e: Event) =>
			setChoiceState((e as CustomEvent<MotionChoice>).detail);
		mq.addEventListener("change", onOs);
		window.addEventListener(CHANGE_EVENT, onChoice);
		return () => {
			mq.removeEventListener("change", onOs);
			window.removeEventListener(CHANGE_EVENT, onChoice);
		};
	}, []);

	const setChoice = useCallback((next: MotionChoice) => {
		if (parseMotionChoice(next) === null) return;
		setChoiceState(next);
		paint(next);
		try {
			window.localStorage.setItem(MOTION_KEY, next);
		} catch {
			// The choice still applies to this page view.
		}
		window.dispatchEvent(new CustomEvent(CHANGE_EVENT, { detail: next }));
	}, []);

	return { reduced: resolveReduced(choice, os), choice, setChoice };
}

/** The common case: just the boolean. */
export function useReducedMotion(): boolean {
	return useMotionPreference().reduced;
}
