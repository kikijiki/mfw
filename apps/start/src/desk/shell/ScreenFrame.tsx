import { lazy, type ReactNode, Suspense, useState } from "react";
import { withBase } from "~/routes";
import { PlanScreen } from "../plan/PlanScreen";
import { IconButton } from "../ui/Button";
import { cx } from "../ui/cx";
import { Menu, type MenuItem } from "../ui/Menu";
import { Empty, Loading } from "../ui/States";
import { type TabItem, TabPanel, Tabs } from "../ui/Tabs";
import { DeskLink } from "./DeskLink";
import type { DeskTab } from "./deskStrip";
import { BackIcon, ForwardIcon, LeanIcon } from "./icons";
import { MiniFace } from "./MiniFace";
import { ScreenHeadSlot } from "./ScreenHead";
import { hasScaffold, inProduction } from "./scaffold/surfaces";
import { scaffoldEnabled } from "./scaffold-flag";
import { linkTo } from "./scaffold-links";
import type { Place } from "./screen";
import {
	DESK_TABS,
	HOME_TABS,
	isHomeKind,
	MORE_PAGES,
	screenWords,
	tabOf,
} from "./screenTabs";
import type { DeskLayout } from "./useDeskLayout";

/** The old pages load only when a scaffold is actually shown. */
const ScaffoldBody = lazy(() => import("./scaffold/bodies"));

export interface ScreenHistory {
	canBack: boolean;
	canForward: boolean;
	back: () => void;
	forward: () => void;
}

/**
 * The lead's screen (right): always-visible folder tabs, the head (back and
 * forward, what this is, lean in), and the page.
 *
 * The tabs are the discoverable answer to "where is the board?": every page of
 * the desk is one click away, and More holds the few that are not tabs. The
 * folder tabs are the P0.1 `Tabs` primitive; they are links, so open in a new
 * tab works.
 *
 * On a phone the screen is a sheet over the conversation with a 54px strip on
 * top (the lead's face and its latest line); tapping the strip lowers it.
 */
export function ScreenFrame({
	place,
	deskTab,
	layout,
	history,
	navigate,
	notFound,
	line,
}: {
	place: Place;
	deskTab: DeskTab | undefined;
	layout: DeskLayout;
	history: ScreenHistory;
	navigate: (to: string) => void;
	notFound?: ReactNode;
	/** The lead's latest line, for the phone strip. */
	line: string;
}) {
	const { screen, project } = place;
	const home = isHomeKind(screen.kind) || project === null;
	const words = screenWords(screen, project);
	const [moreOpen, setMoreOpen] = useState(false);
	const [headSlot, setHeadSlot] = useState<HTMLElement | null>(null);
	const specs = home ? HOME_TABS : DESK_TABS;
	const selected = tabOf(screen.kind);

	const tabs: TabItem[] = specs.map((t) => ({
		id: t.id,
		label: t.label,
		href: t.screen ? withBase(linkTo(t.screen, project)) : undefined,
	}));
	const onTab = (id: string) => {
		const spec = specs.find((t) => t.id === id);
		if (!spec) return;
		if (!spec.screen) return setMoreOpen(true);
		navigate(linkTo(spec.screen, project));
	};
	const moreItems: MenuItem[] = MORE_PAGES.map((p) => ({
		id: p.id,
		label: p.label,
		hint: p.hint,
		current: p.screen?.kind === screen.kind,
		onSelect: () => p.screen && navigate(linkTo(p.screen, project)),
	}));

	return (
		<section
			className="dk-screen dk-chalk"
			aria-label="The lead's screen"
			data-open={layout.sheetOpen}
			data-kind={screen.kind}
		>
			<button
				type="button"
				className="dk-screen__strip"
				onClick={() => layout.setSheetOpen(false)}
			>
				<MiniFace state={deskTab?.face ?? "resting"} size="m" />
				<span className="dk-screen__line">{line}</span>
				<span className="dk-sr">Back to the conversation</span>
			</button>

			<div className="dk-screen__tabs">
				<Tabs
					tabs={tabs}
					value={selected}
					onValueChange={onTab}
					label={home ? "Pages of Home" : `Pages of ${project}`}
					idBase="dk-screen"
				/>
				{home ? null : (
					<Menu
						open={moreOpen}
						onOpenChange={setMoreOpen}
						align="end"
						trigger={<span className="dk-screen__more-anchor" />}
						items={moreItems}
					/>
				)}
			</div>

			<div className="dk-screen__head">
				<div className="dk-screen__nav">
					<IconButton
						label="Back"
						tip="Back (Alt ←)"
						icon={<BackIcon />}
						size="sm"
						disabled={!history.canBack}
						onClick={history.back}
					/>
					<IconButton
						label="Forward"
						tip="Forward (Alt →)"
						icon={<ForwardIcon />}
						size="sm"
						disabled={!history.canForward}
						onClick={history.forward}
					/>
				</div>
				<div className="dk-screen__title" ref={setHeadSlot}>
					{words.kicker ? (
						<p className="dk-screen__kicker">{words.kicker}</p>
					) : null}
					{words.title ? <h1>{words.title}</h1> : null}
				</div>
				<IconButton
					label={layout.lean ? "Sit back" : "Lean in"}
					tip={
						layout.lean
							? "Sit back: give the conversation its room (\\)"
							: "Lean in: give the screen more room (\\)"
					}
					icon={<LeanIcon />}
					size="sm"
					pressed={layout.lean}
					className="dk-screen__lean"
					onClick={layout.toggleLean}
				/>
				<button
					type="button"
					className="dk-screen__close"
					onClick={() => layout.setSheetOpen(false)}
				>
					Close
				</button>
			</div>

			<TabPanel
				idBase="dk-screen"
				id={selected || specs[0]?.id || "plan"}
				className="dk-screen__body"
			>
				{place.scaffold || inProduction(screen.kind) ? (
					<div
						className={cx("dk-scaffold", "mfw-v2")}
						data-scaffold={screen.kind}
					>
						<p className="dk-scaffold__stamp">Old view (temporary)</p>
						<div className="dk-scaffold__page">
							<Suspense fallback={<Loading label="Opening the old view" />}>
								<ScaffoldBody place={place} />
							</Suspense>
						</div>
					</div>
				) : screen.kind === "plan" && project !== null ? (
					<ScreenHeadSlot.Provider value={headSlot}>
						<PlanScreen project={project} navigate={navigate} screen={screen} />
					</ScreenHeadSlot.Provider>
				) : screen.kind === "not-found" ? (
					(notFound ?? <NotFoundBody />)
				) : (
					<Rebuilding place={place} navigate={navigate} />
				)}
			</TabPanel>
		</section>
	);
}

export function NotFoundBody() {
	return (
		<Empty>
			<p>Nothing is here. That link doesn't lead anywhere I know.</p>
		</Empty>
	);
}

/**
 * A screen that has no rebuilt page yet. In a production build it says so and
 * links nowhere. With scaffolds on (dev, or `MFW_UI_SCAFFOLD=1`) and an old
 * page that can stand in, one link opens it, marked temporary.
 */
export function Rebuilding({
	place,
	navigate,
}: {
	place: Place;
	navigate: (to: string) => void;
}) {
	const { screen, project } = place;
	const stand = scaffoldEnabled() && hasScaffold(screen.kind);
	return (
		<div className="dk-rebuilding">
			<Empty
				action={
					stand ? (
						<DeskLink
							to={linkTo(screen, project)}
							navigate={navigate}
							className="dk-btn"
							data-variant="link"
						>
							Open the old view (temporary)
						</DeskLink>
					) : undefined
				}
			>
				<p>This view is being rebuilt.</p>
			</Empty>
		</div>
	);
}
