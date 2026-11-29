/**
 * The desk's saved layout, applied before the first paint.
 *
 * The server draws the desk with no knowledge of this device, so a saved lean
 * or divider width used to arrive after the app had started, and the panes
 * moved once the owner could already see them. The inline <head> script (the
 * same one that sets the light, with the response's CSP nonce) puts what this
 * device saved on <html>:
 *
 *  - `data-boot-lean="in"` when the desk should start leaning in (the saved
 *    choice, or with none the automatic rule for this address and window);
 *  - `data-boot-split` and `--dk-boot-share`, the saved width as a share of
 *    the window.
 *
 * `shell.css` and `lead.css` draw those exactly as the running app will, and
 * `useDeskLayout.ts` removes them once its own state is drawn. A stored value
 * is never trusted: `in` or `out` and a plain decimal between 0 and 1 are the
 * only ones read, and what is written is the parsed number.
 */

import { AUTO_LEAN_BELOW, LEAN_KEY } from "./layout";
import { LEAD_WIDTH_KEY } from "./split";

const BOOT_LEAN_ATTR = "data-boot-lean";
const BOOT_SPLIT_ATTR = "data-boot-split";
const BOOT_SHARE_VAR = "--dk-boot-share";

/** The addresses of the screens that lean in by themselves (`AUTO_LEAN_KINDS`: a run, a review, a comparison); held to `placeOf` by the test. */
const AUTO_LEAN_PATH =
	"/p/[^/]+/(runs/[^/]+|review/[^/]+|n/(run|sub|group)(:|%3[Aa]).+)/?$";

/** A constant: nothing of a request is in it. */
export function layoutBootScript(): string {
	return `(function(){
var r=document.documentElement;
function g(k){try{return localStorage.getItem(k)}catch(e){return null}}
var l=g(${JSON.stringify(LEAN_KEY)});
if(l==="in"||(l!=="out"&&innerWidth<${AUTO_LEAN_BELOW}&&new RegExp(${JSON.stringify(AUTO_LEAN_PATH)}).test(location.pathname)))r.setAttribute("${BOOT_LEAN_ATTR}","in");
var s=g(${JSON.stringify(LEAD_WIDTH_KEY)});
if(typeof s==="string"&&/^0?\\.\\d{1,20}$/.test(s)){var n=Number(s);if(n>0&&n<1){r.setAttribute("${BOOT_SPLIT_ATTR}","");r.style.setProperty("${BOOT_SHARE_VAR}",String(n))}}
})()`;
}

/** The app draws the layout itself now. */
export function endLayoutBoot(root: {
	removeAttribute(name: string): void;
	style: { removeProperty(name: string): void };
}): void {
	root.removeAttribute(BOOT_LEAN_ATTR);
	root.removeAttribute(BOOT_SPLIT_ATTR);
	root.style.removeProperty(BOOT_SHARE_VAR);
}
