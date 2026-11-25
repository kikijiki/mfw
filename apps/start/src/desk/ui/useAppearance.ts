import { useCallback, useEffect, useRef, useState } from "react";
import {
	DENSITIES,
	DENSITY_KEY,
	type Density,
	LIGHT_CHOICES,
	LIGHT_KEY,
	type Light,
	type LightChoice,
	parseLightChoice,
	resolveLight,
} from "./appearance";

/** Tells every mounted `useAppearance` that another one changed the choice. */
const CHANGE_EVENT = "mfw:appearance-change";

/** Storage can throw (private window, blocked site data); a preference is never worth a crash. */
function readStored(key: string): string | null {
	try {
		return window.localStorage.getItem(key);
	} catch {
		return null;
	}
}

function writeStored(key: string, value: string): void {
	try {
		window.localStorage.setItem(key, value);
	} catch {
		// The choice still applies to this page view.
	}
}

function osIsDark(): boolean {
	return window.matchMedia("(prefers-color-scheme: dark)").matches;
}

function applyLight(light: Light): void {
	document.documentElement.setAttribute("data-light", light);
}

function applyDensity(density: Density): void {
	const root = document.documentElement;
	if (density === "comfortable") root.removeAttribute("data-density");
	else root.setAttribute("data-density", density);
}

/** `?light=`: a shared link's light, shown without being saved. */
function dropUrlLight(): void {
	const url = new URL(window.location.href);
	if (!url.searchParams.has("light")) return;
	url.searchParams.delete("light");
	window.history.replaceState(window.history.state, "", url);
}

export interface Appearance {
	/** What the owner chose on this device. */
	light: LightChoice;
	setLight: (choice: LightChoice) => void;
	/** What the page paints right now, System resolved. */
	resolved: Light;
	density: Density;
	setDensity: (density: Density) => void;
}

export function useAppearance(): Appearance {
	// SSR-safe defaults, corrected on mount (reading storage in render would break hydration).
	const [light, setLightState] = useState<LightChoice>("system");
	const [density, setDensityState] = useState<Density>("comfortable");
	const [osDark, setOsDark] = useState(false);
	const choice = useRef<LightChoice>("system");

	useEffect(() => {
		const stored = parseLightChoice(readStored(LIGHT_KEY)) ?? "system";
		const storedDensity = DENSITIES.includes(readStored(DENSITY_KEY) as Density)
			? (readStored(DENSITY_KEY) as Density)
			: "comfortable";
		choice.current = stored;
		setLightState(stored);
		setDensityState(storedDensity);
		const mq = window.matchMedia("(prefers-color-scheme: dark)");
		setOsDark(mq.matches);

		// Under System the page follows the OS as it flips. The first paint was
		// resolved by the boot script (which also honours a shared `?light=`), so
		// nothing is applied on mount.
		const onOs = (e: MediaQueryListEvent) => {
			setOsDark(e.matches);
			if (choice.current === "system") applyLight(e.matches ? "lamp" : "day");
		};
		const onChange = (e: Event) => {
			choice.current = (e as CustomEvent<LightChoice>).detail;
			setLightState(choice.current);
		};
		mq.addEventListener("change", onOs);
		window.addEventListener(CHANGE_EVENT, onChange);
		return () => {
			mq.removeEventListener("change", onOs);
			window.removeEventListener(CHANGE_EVENT, onChange);
		};
	}, []);

	const setLight = useCallback((next: LightChoice) => {
		if (!LIGHT_CHOICES.includes(next)) return;
		choice.current = next;
		setLightState(next);
		applyLight(resolveLight(next, osIsDark()));
		writeStored(LIGHT_KEY, next);
		dropUrlLight();
		window.dispatchEvent(new CustomEvent(CHANGE_EVENT, { detail: next }));
	}, []);

	const setDensity = useCallback((next: Density) => {
		setDensityState(next);
		applyDensity(next);
		writeStored(DENSITY_KEY, next);
	}, []);

	return {
		light,
		setLight,
		resolved: resolveLight(light, osDark),
		density,
		setDensity,
	};
}

/** True while the page paints Lamp. Re-evaluated when `data-light` changes. */
export function useIsLamp(): boolean {
	const [lamp, setLamp] = useState(false);
	useEffect(() => {
		const root = document.documentElement;
		const read = () => setLamp(root.getAttribute("data-light") === "lamp");
		read();
		const observer = new MutationObserver(read);
		observer.observe(root, {
			attributes: true,
			attributeFilter: ["data-light"],
		});
		return () => observer.disconnect();
	}, []);
	return lamp;
}
