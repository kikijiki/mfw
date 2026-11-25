/**
 * Appearance, stored per device.
 *
 * The choice is "Light: Daylight / Lamp / System" and lives in localStorage.
 * What the page paints is `data-light` on <html>: always "day" or "lamp"
 * (System is resolved from the OS before paint and re-resolved when the OS
 * changes). Density is the other per-device choice, `data-density`.
 *
 * This file is pure: the React hook is `useAppearance.ts` and the inline
 * script element is `BootScript.tsx`.
 */

export const LIGHT_CHOICES = ["system", "day", "lamp"] as const;
export type LightChoice = (typeof LIGHT_CHOICES)[number];
/** What the page paints. */
export type Light = "day" | "lamp";

export const DENSITIES = ["comfortable", "compact"] as const;
export type Density = (typeof DENSITIES)[number];

export const LIGHT_LABEL: Record<LightChoice, string> = {
	system: "System",
	day: "Daylight",
	lamp: "Lamp",
};

/** The boot script reads these two keys as literals: change one, change the other. */
export const LIGHT_KEY = "mfw:v3:light";
export const DENSITY_KEY = "mfw:v2:density";

export function parseLightChoice(raw: unknown): LightChoice | null {
	return LIGHT_CHOICES.includes(raw as LightChoice)
		? (raw as LightChoice)
		: null;
}

/** System follows the OS; without a preference the page is Daylight. */
export function resolveLight(choice: LightChoice, osDark: boolean): Light {
	if (choice === "system") return osDark ? "lamp" : "day";
	return choice;
}

/**
 * The inline <head> script: sets `data-light` (and `data-density`) before the
 * body paints. A constant, built from the two keys only: no request data is
 * interpolated. Each storage read is guarded on its own, so blocked storage
 * still leaves a correct light.
 *
 * Precedence: a shared link's `?light=day|lamp` (shown, not saved), then the
 * stored choice, then System.
 */
export function lightBootScript(): string {
	return `(function(){
var r=document.documentElement;
function g(k){try{return localStorage.getItem(k)}catch(e){return null}}
var q;try{q=new URLSearchParams(location.search)}catch(e){q=null}
var c=q&&q.get("light");
if(c!=="day"&&c!=="lamp")c=g(${JSON.stringify(LIGHT_KEY)});
if(c!=="day"&&c!=="lamp"){
var os=false;try{os=matchMedia("(prefers-color-scheme: dark)").matches}catch(e){}
c=os?"lamp":"day";
}
r.setAttribute("data-light",c);
if(g(${JSON.stringify(DENSITY_KEY)})==="compact")r.setAttribute("data-density","compact");
})()`;
}
