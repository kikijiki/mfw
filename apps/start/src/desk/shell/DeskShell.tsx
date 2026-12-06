import { deskForAddress } from "@mfw/daemon/lead/desk-name";
import { useQueryClient } from "@tanstack/react-query";
import {
	type CSSProperties,
	type ReactNode,
	useCallback,
	useContext,
	useEffect,
	useRef,
	useState,
} from "react";
import { useKeyBindings } from "../../lib/keyboard";
import { LiveContext, useLive, useLiveChannel } from "../../lib/live";
import { ToastProvider } from "../../lib/toast";
import { useTRPC } from "../../lib/trpc";
import { HomeSide, LeadSide } from "../lead/LeadSide";
import { PointingProvider } from "../lead/PointingProvider";
import { seeTurns } from "../lead/turnStore";
import { Button } from "../ui/Button";
import { ChromeView, useDeskStrip } from "./Chrome";
import { backBinding, crumbFor, overlayOpen, type Trail } from "./crumb";
import { DeskNotices } from "./DeskNotices";
import { type DeskStripView, tabTitle } from "./deskStrip";
import { sheetOpensOnMove, sheetStartsOpen } from "./layout";
import { NoDeskScreen } from "./NoDeskScreen";
import { PeekScreen } from "./PeekScreen";
import { ScreenFrame } from "./ScreenFrame";
import { Splitter } from "./Splitter";
import { OpenDeskStart, StartingStrip } from "./StartingScreen";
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
	/** The server looked and found no desk of this page's name (its document is a 404). What it says until the browser has read the desks itself. */
	serverSaysNoDesk?: boolean;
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

function Frame({
	place,
	navigate,
	history,
	notFound,
	serverSaysNoDesk = false,
}: DeskShellProps) {
	const view = useDeskStrip();
	const live = useLive();
	const { screen } = place;
	// A spelling that could be another desk's means no desk, even where one has the tidied name.
	const mistakable =
		place.spelled !== undefined &&
		deskForAddress(
			place.spelled,
			view.tabs.map((t) => t.project),
		) === null;
	const deskTab = mistakable
		? undefined
		: view.tabs.find((t) => t.project === place.project);
	// An address naming a desk there is none of. Until the browser has read the desks, the server's answer for this page stands.
	const noDesk =
		place.project !== null && (view.listed ? !deskTab : serverSaysNoDesk)
			? (place.spelled ?? place.project)
			: null;
	useRecheckDesks(noDesk);
	/** The desk the owner is at: none at Home, and none at an address with no desk. */
	const project = noDesk === null ? place.project : null;
	const atHome =
		noDesk === null && (project === null || isHomeKind(screen.kind));

	// The phone's sheet starts open for a deep link, and opens on every move after.
	const layout = useDeskLayoutState(screen.kind, sheetStartsOpen(screen.kind));
	const { setSheetOpen, phone, quiet } = layout;
	// With no desk, the screen is all there is to say: the sheet is up.
	const sheetOpen = noDesk !== null || layout.sheetOpen;
	const here = `${place.scaffold}:${project}:${JSON.stringify(screen)}`;
	// the address itself, which has its desk's name even where there is no desk of it
	const link = linkTo(screen, place.project);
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
		layout.phone && !sheetOpen ? (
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
		onEscape:
			noDesk === null && crumb && !(phone && !sheetOpen) ? goBack : null,
	});

	return (
		<DeskLayoutProvider value={layout}>
			<PointingProvider project={project} place={place} navigate={navigate}>
				<div
					className="dk-desk"
					data-lean={layout.lean}
					data-split={layout.split.applied ? "set" : undefined}
					data-ease={layout.split.ease ? "" : undefined}
					data-phone={layout.phone}
					data-sheet={sheetOpen}
					data-stale={live.status === "offline" ? "" : undefined}
				>
					{/* Only where there is an input to skip to: not on Home, and not while the phone's sheet covers it. */}
					{project !== null && !atHome && !covered ? (
						<a className="dk-skip" href="#dk-lead-input">
							Skip to the conversation
						</a>
					) : null}
					<StartLine />
					<ChromeView
						project={project}
						atHome={atHome}
						view={view}
						navigate={navigate}
						onAddDesk={() => setAddDesk(true)}
					/>
					<LiveBanner />
					<DeskNotices
						names={view.tabs.map((t) => t.project)}
						current={place.project}
					/>
					<main
						className="dk-desk__main"
						// On the grid, not the root: a drag writes it every frame (`splitPress.ts`), and a variable on the root would restyle the whole desk each time.
						style={
							layout.split.applied
								? ({
										"--dk-lead-w": `${layout.split.sitting}px`,
									} as CSSProperties)
								: undefined
						}
					>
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
						{noDesk !== null ? (
							<NoDeskScreen project={noDesk} view={view} navigate={navigate} />
						) : (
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
						)}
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

/** An address names a desk the list does not have: read the list again, once for that name, in case the desk was attached since (from the command line, or another device). */
function useRecheckDesks(noDesk: string | null) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	useEffect(() => {
		if (noDesk === null) return;
		void queryClient.invalidateQueries(trpc.system.projects.queryFilter());
	}, [noDesk, queryClient, trpc]);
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

/** A start of the server under this open desk, across the top. */
function StartLine() {
	const start = useContext(OpenDeskStart);
	return start ? <StartingStrip {...start} /> : null;
}

/**
 * The line across the top while the channel is not healthy. It says what the
 * records are: the last contact, nothing more. Retry redials at once. A start
 * says it in its own strip instead.
 */
export function LiveBanner() {
	const { status, signedOut, lastContactAt, reconnect } = useLive();
	const start = useContext(OpenDeskStart);
	if (status === "connected" || (start && !signedOut)) return null;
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
