import { type ReactNode, useEffect, useRef, useState } from "react";
import { useKeyBindings } from "../../lib/keyboard";
import { LiveContext, useLive, useLiveChannel } from "../../lib/live";
import { ToastProvider } from "../../lib/toast";
import { HomeSide, LeadSide } from "../lead/LeadSide";
import { Button } from "../ui/Button";
import { ChromeView, useDeskStrip } from "./Chrome";
import { type DeskStripView, type DeskTab, tabTitle } from "./deskStrip";
import { sheetStartsOpen } from "./layout";
import { ScreenFrame, type ScreenHistory } from "./ScreenFrame";
import { LegacyOverlays } from "./scaffold/overlays";
import { linkTo } from "./scaffold-links";
import type { Place } from "./screen";
import { chordTarget, isHomeKind } from "./screenTabs";
import { DeskLayoutProvider, useDeskLayoutState } from "./useDeskLayout";

export interface DeskShellProps {
	/** Where the owner is: the desk (or Home) and what is on its screen. */
	place: Place;
	/** Go to an in-app path (no mount prefix). */
	navigate: (to: string) => void;
	history: ScreenHistory;
	/** The page for an unknown path (the router's not-found), shown on the screen. */
	notFound?: ReactNode;
}

/**
 * The desk: the one shell every screen of the app lives in (except sign-in).
 * The chrome across the top, the lead's side on the left, the lead's screen on
 * the right. It owns, once for the whole app:
 *
 *  - the ONE live subscription per project (`useLiveChannel`), published to
 *    everyone below through `LiveContext`; no screen opens its own;
 *  - the toast viewport, where the error policy lands;
 *  - the layout state (lean in or out, the phone's sheet).
 *
 * The screen is derived from the URL by the caller (`screenOf`); the shell
 * never keeps its own idea of where you are.
 */
export function DeskShell(props: DeskShellProps) {
	return (
		<ToastProvider>
			<LiveRoot {...props} />
		</ToastProvider>
	);
}

/** Separate so `useLiveChannel` runs under the toast provider and can raise toasts. */
function LiveRoot(props: DeskShellProps) {
	const live = useLiveChannel();
	return (
		<LiveContext.Provider value={live}>
			<Frame {...props} />
		</LiveContext.Provider>
	);
}

function Frame({ place, navigate, history, notFound }: DeskShellProps) {
	const view = useDeskStrip();
	const live = useLive();
	const { project, screen } = place;
	const atHome = project === null || isHomeKind(screen.kind);
	const deskTab = view.tabs.find((t) => t.project === project);

	// The phone's sheet starts open for a deep link, and opens on every move after.
	const layout = useDeskLayoutState(screen.kind, sheetStartsOpen(screen.kind));
	const { setSheetOpen, phone } = layout;
	const here = `${place.scaffold}:${project}:${JSON.stringify(screen)}`;
	const seen = useRef(here);
	useEffect(() => {
		if (seen.current === here) return;
		seen.current = here;
		if (phone) setSheetOpen(true);
	}, [here, phone, setSheetOpen]);

	// The tab title is the badge for a backgrounded window.
	useEffect(() => {
		document.title = tabTitle(view.needsTotal, atHome ? null : project);
	}, [view.needsTotal, project, atHome]);

	const strip =
		layout.phone && !layout.sheetOpen ? (
			<PeekScreen tab={deskTab} view={view} onOpen={() => setSheetOpen(true)} />
		) : null;
	const [addDesk, setAddDesk] = useState(false);
	useShellKeys({ navigate, history, layout, project });

	return (
		<DeskLayoutProvider value={layout}>
			<div
				className="dk-desk"
				data-lean={layout.lean}
				data-phone={layout.phone}
				data-sheet={layout.sheetOpen}
				data-stale={live.status === "offline" ? "" : undefined}
			>
				<a className="dk-skip" href="#dk-lead-input">
					Skip to the conversation
				</a>
				<ChromeView
					project={project}
					atHome={atHome}
					view={view}
					navigate={navigate}
					onAddDesk={() => setAddDesk(true)}
				/>
				<LiveBanner />
				<main className="dk-desk__main">
					<aside className="dk-desk__lead" aria-label="The lead's side">
						{project !== null && !atHome ? (
							<LeadSide
								project={project}
								names={view.tabs.map((t) => t.project)}
								tab={deskTab}
								navigate={navigate}
								strip={strip}
							/>
						) : (
							<HomeSide view={view} navigate={navigate} strip={strip} />
						)}
					</aside>
					<ScreenFrame
						place={place}
						deskTab={deskTab}
						layout={layout}
						history={history}
						navigate={navigate}
						notFound={notFound}
						line={leadLine(view, project)}
					/>
				</main>
				<LegacyOverlays
					project={project ?? undefined}
					addDeskOpen={addDesk}
					onAddDeskOpenChange={setAddDesk}
				/>
			</div>
		</DeskLayoutProvider>
	);
}

/**
 * The phone's 54px strip between the conversation and the talk row: what is
 * going on, in the records' own counts, and a tap opens the screen as a sheet.
 */
function PeekScreen({
	tab,
	view,
	onOpen,
}: {
	tab: DeskTab | undefined;
	view: DeskStripView;
	onOpen: () => void;
}) {
	const runs = tab ? tab.runs : view.runsTotal;
	const needs = tab ? tab.needs : view.needsTotal;
	const parts = [
		runs > 0 ? `${runs} working` : null,
		needs > 0 ? `${needs} for you` : null,
	].filter((x): x is string => x !== null);
	return (
		<button type="button" className="dk-peekstrip" onClick={onOpen}>
			<span className="dk-peekstrip__text">
				{parts.length > 0 ? parts.join(" \u00b7 ") : "Nothing running"}
			</span>
			<span className="dk-peekstrip__chev" aria-hidden="true">
				{"\u203a"}
			</span>
			<span className="dk-sr">Show the screen</span>
		</button>
	);
}

/** The lead's one line for the phone strip, from the records the strip already reads. */
function leadLine(view: DeskStripView, project: string | null): string {
	const tab = view.tabs.find((t) => t.project === project);
	return tab ? tab.label : "Home";
}

/** The screen's own keys: lean in, history, and the `g` chords. */
function useShellKeys({
	navigate,
	history,
	layout,
	project,
}: {
	navigate: (to: string) => void;
	history: ScreenHistory;
	layout: { toggleLean: () => void };
	project: string | null;
}) {
	const go = (key: string) => () => {
		const target = chordTarget(key, project !== null);
		if (target === null) return;
		if (target === "home") return navigate(linkTo({ kind: "home" }, null));
		if (target === "settings")
			return navigate(linkTo({ kind: "settings" }, null));
		navigate(linkTo(target, project));
	};
	useKeyBindings([
		{
			key: "\\",
			label: "Lean in or sit back",
			group: "Desk",
			run: layout.toggleLean,
		},
		{
			key: "alt+ArrowLeft",
			label: "Back on the screen",
			group: "Desk",
			allowInInput: true,
			enabled: history.canBack,
			run: history.back,
		},
		{
			key: "alt+ArrowRight",
			label: "Forward on the screen",
			group: "Desk",
			allowInInput: true,
			enabled: history.canForward,
			run: history.forward,
		},
		{ key: "g p", label: "The plan", group: "Go to", run: go("p") },
		{ key: "g b", label: "The board", group: "Go to", run: go("b") },
		{ key: "g t", label: "The timeline", group: "Go to", run: go("t") },
		{ key: "g d", label: "Docs", group: "Go to", run: go("d") },
		{ key: "g r", label: "The repo", group: "Go to", run: go("r") },
		{ key: "g h", label: "Home", group: "Go to", run: go("h") },
		{ key: "g ,", label: "Settings", group: "Go to", run: go(",") },
	]);
}

/**
 * The line across the top while the channel is not healthy. It says what the
 * records are: the last contact, nothing more. Retry redials at once.
 */
function LiveBanner() {
	const { status, signedOut, lastContactAt, reconnect } = useLive();
	if (status === "connected") return null;
	const ago =
		lastContactAt === null
			? null
			: Math.max(1, Math.round((Date.now() - lastContactAt) / 60_000));
	return (
		<div className="dk-banner" role="status" data-status={status}>
			<span>
				{signedOut
					? "You are signed out. Sign in again to see what is happening."
					: status === "offline"
						? `I lost the connection${ago === null ? "" : ` ${ago} min ago`}. What you see is as of then.`
						: "Reconnecting…"}
			</span>
			{status === "offline" && !signedOut ? (
				<Button variant="link" size="sm" onClick={reconnect}>
					Try again
				</Button>
			) : null}
		</div>
	);
}
