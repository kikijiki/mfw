import { freshTurn, useTurns } from "../lead/turnStore";
import type { DeskStripView, DeskTab } from "./deskStrip";

/** What is going on, in the records' own counts: only a running run is "working". */
export function peekStripLine(
	tab: DeskTab | undefined,
	view: DeskStripView,
): string {
	const runs = tab ? tab.runs : view.runsTotal;
	const reviews = tab ? tab.reviews : view.reviewsTotal;
	const open = tab ? tab.open : view.openTotal;
	const needs = tab ? tab.needs : view.needsTotal;
	const parts = [
		runs > 0 ? `${runs} working` : null,
		reviews > 0
			? `${reviews} ${reviews === 1 ? "review" : "reviews"} waiting`
			: null,
		open > 0 && runs === 0
			? `${open} ${open === 1 ? "run" : "runs"} still open`
			: null,
		needs > 0 ? `${needs} for you` : null,
	].filter((x): x is string => x !== null);
	return parts.length > 0 ? parts.join(" · ") : "Nothing running";
}

/**
 * The phone's 54px strip between the conversation and the talk row: what is
 * going on, in the records' own counts, and a tap opens the screen as a sheet.
 */
export function PeekScreen({
	project,
	tab,
	view,
	onOpen,
}: {
	project: string | null;
	tab: DeskTab | undefined;
	view: DeskStripView;
	onOpen: () => void;
}) {
	// A turn the owner has not looked at takes the strip: it is the one line always in view above the talk row. `useTurns` redraws the strip when a turn arrives or is seen.
	useTurns(project ?? "");
	const turn = freshTurn(project ?? "");
	return (
		<button
			type="button"
			className="dk-peekstrip"
			data-turn={turn ? "" : undefined}
			onClick={onOpen}
		>
			<span className="dk-peekstrip__text">
				{turn ? turn.text : peekStripLine(tab, view)}
			</span>
			{turn ? <span className="dk-peekstrip__open">Open it</span> : null}
			<span className="dk-peekstrip__chev" aria-hidden="true">
				{"›"}
			</span>
			<span className="dk-sr">Show the screen</span>
		</button>
	);
}
