import {
	type CSSProperties,
	type ReactNode,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import { useKeyBindings } from "../../lib/keyboard";
import { LiveContext, useLive, useLiveChannel } from "../../lib/live";
import { ToastProvider } from "../../lib/toast";
import { HomeSide, LeadSide } from "../lead/LeadSide";
import { PointingProvider } from "../lead/PointingProvider";
import { seeTurns } from "../lead/turnStore";
import { Button } from "../ui/Button";
import { ChromeView, useDeskStrip } from "./Chrome";
import { backBinding, crumbFor, overlayOpen, type Trail } from "./crumb";
import { type DeskStripView, tabTitle } from "./deskStrip";
import { sheetOpensOnMove, sheetStartsOpen } from "./layout";
import { PeekScreen } from "./PeekScreen";
import { ScreenFrame } from "./ScreenFrame";
import { Splitter } from "./Splitter";
import { LegacyOverlays } from "./scaffold/overlays";
import { linkTo } from "./scaffold-links";
import type { Place } from "./screen";
import { chordTarget, isHomeKind } from "./screenTabs";
import { DeskLayoutProvider, useDeskLayoutState } from "./useDeskLayout";

/** The pane the divider sizes. */
const LEAD_PANE_ID = "dk-lead-pane";

/** The router's own history: where in it we are, and how to move. */
export interface ScreenHistory {
	index: number;
	canBack: boolean;
	canForward: boolean;
	back: () => void;
	forward: () => void;
	go: (delta: number) => void;
}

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
	const { setSheetOpen, sheetOpen, phone, quiet } = layout;
	const here = `${place.scaffold}:${project}:${JSON.stringify(screen)}`;
	const link = linkTo(screen, project);
	const seen = useRef(here);
	useEffect(() => {
		if (seen.current === here) return;
		seen.current = here;
		if (sheetOpensOnMove({ phone, quiet: quiet.take(link) }))
			setSheetOpen(true);
	}, [here, link, phone, setSheetOpen, quiet]);

	// The open sheet covers the conversation. Nothing under it keeps or takes focus (a keyboard would type into a box nobody can see): it is `inert`, and what asks for the input brings the sheet down first (`goToTalk`).
	const lead = useRef<HTMLElement>(null);
	const covered = phone && sheetOpen;
	useEffect(() => {
		if (!covered) return;
		if (project !== null) seeTurns(project);
		const el = document.activeElement;
		if (el instanceof HTMLElement && lead.current?.contains(el)) el.blur();
	}, [covered, project]);

	// The tab title is the badge for a backgrounded window.
	useEffect(() => {
		document.title = tabTitle(view.needsTotal, atHome ? null : project);
	}, [view.needsTotal, project, atHome]);

	const strip =
		layout.phone && !layout.sheetOpen ? (
			<PeekScreen
				project={project}
				tab={deskTab}
				view={view}
				onOpen={() => setSheetOpen(true)}
			/>
		) : null;
	const [addDesk, setAddDesk] = useState(false);

	// The place seen at each history index, which is what a detail's breadcrumb names.
	const trail = useRef<Trail>([]);
	trail.current[history.index] = place;
	const crumb = crumbFor(place, trail.current, history.index);
	const goBack = useCallback(() => {
		if (!crumb) return;
		if (crumb.steps !== null) history.go(-crumb.steps);
		else navigate(linkTo(crumb.to, project));
	}, [crumb, history, navigate, project]);
	useShellKeys({
		navigate,
		history,
		layout,
		project,
		// On a phone with the sheet down, the screen is not what the owner is looking at.
		onEscape: crumb && !(phone && !layout.sheetOpen) ? goBack : null,
	});

	return (
		<DeskLayoutProvider value={layout}>
			<PointingProvider project={project} place={place} navigate={navigate}>
				<div
					className="dk-desk"
					data-lean={layout.lean}
					data-split={layout.split.applied ? "set" : undefined}
					data-ease={layout.split.ease ? "" : undefined}
					style={
						layout.split.applied
							? ({
									"--dk-lead-w": `${layout.split.sitting}px`,
								} as CSSProperties)
							: undefined
					}
					data-phone={layout.phone}
					data-sheet={layout.sheetOpen}
					data-stale={live.status === "offline" ? "" : undefined}
				>
					{/* Only where there is an input to skip to: not on Home, and not while the phone's sheet covers it. */}
					{project !== null && !atHome && !covered ? (
						<a className="dk-skip" href="#dk-lead-input">
							Skip to the conversation
						</a>
					) : null}
					<ChromeView
						project={project}
						atHome={atHome}
						view={view}
						navigate={navigate}
						onAddDesk={() => setAddDesk(true)}
					/>
					<LiveBanner />
					<main className="dk-desk__main">
						<aside
							ref={lead}
							id={LEAD_PANE_ID}
							className="dk-desk__lead"
							aria-label="The lead's side"
							inert={covered}
						>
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
						<Splitter layout={layout} controls={LEAD_PANE_ID} />
						<ScreenFrame
							place={place}
							deskTab={deskTab}
							layout={layout}
							crumb={crumb}
							onBack={goBack}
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
			</PointingProvider>
		</DeskLayoutProvider>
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
	onEscape,
}: {
	navigate: (to: string) => void;
	history: ScreenHistory;
	layout: { toggleLean: () => void };
	project: string | null;
	/** The breadcrumb's way back; `null` where there is none. */
	onEscape: (() => void) | null;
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
		backBinding({
			enabled: onEscape !== null,
			run: () => onEscape?.(),
			overlayOpen,
		}),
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
