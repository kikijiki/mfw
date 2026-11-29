import { type ComponentType, lazy, useEffect, useState } from "react";
import { noteEarlyInput, type Page } from "./early-input";
import type { Place } from "./screen";

/**
 * The old page in the lead's screen. Its code is a part of its own, loaded
 * when one is shown.
 *
 * A page the server already rendered with one must have that code BEFORE React
 * takes the page over: a part still loading then is replaced by its loading
 * line at the first update from above it, and whatever the person had typed
 * into the server's fields goes with them.
 */

type Body = ComponentType<{ place: Place }>;

let loaded: Body | null = null;
const load = () =>
	import("./scaffold/bodies").then((module) => {
		loaded = module.default;
		return module;
	});
const LazyBody = lazy(load);

/** Types the early input in again; set while a server's page waits for React. */
let retype: (() => void) | null = null;

/** The longest the page waits for that code before React takes it anyway. */
const WAIT_MS = 5_000;

/**
 * Called before the browser hydrates (`router.tsx`), which waits for it with
 * the server's page on screen. A part that cannot be fetched, or whose
 * download stalls, holds nothing up for long: the rest of the page answers,
 * and the part says what became of it.
 */
export async function loadRenderedOldView(
	page: Page & { querySelector(selector: string): unknown },
	fetched: () => Promise<unknown> = load,
	waitMs = WAIT_MS,
): Promise<void> {
	if (!page.querySelector("[data-scaffold]")) return;
	let waited: ReturnType<typeof setTimeout> | undefined;
	await Promise.race([
		fetched().catch(() => {}),
		new Promise<void>((resolve) => {
			waited = setTimeout(resolve, waitMs);
		}),
	]);
	clearTimeout(waited);
	// The last thing before React starts on the page.
	retype = noteEarlyInput(page);
}

export function OldView({ place }: { place: Place }) {
	// Chosen once for as long as it is shown: another component in its place
	// would build the page again, and lose what is on it.
	const [Shown] = useState<Body>(() => loaded ?? LazyBody);
	// Runs after the page's own effects: React has all of it by now.
	useEffect(() => {
		retype?.();
		retype = null;
	}, []);
	return <Shown place={place} />;
}
