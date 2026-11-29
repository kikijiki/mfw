import { type ReactNode, Suspense, useState } from "react";
import { withBase } from "~/routes";
import { PlanScreen } from "../plan/PlanScreen";
import { SpendScreen } from "../screens/spend/SpendScreen";
import { TaskScreen } from "../screens/task/TaskScreen";
import { SinceScreen } from "../since/SinceScreen";
import { IconButton } from "../ui/Button";
import { cx } from "../ui/cx";
import { Empty, Loading } from "../ui/States";
import { type TabItem, TabPanel } from "../ui/Tabs";
import type { Crumb } from "./crumb";
import { DeskLink } from "./DeskLink";
import { deskFullName } from "./deskLabel";
import type { DeskTab } from "./deskStrip";
import { LeanIcon } from "./icons";
import { MiniFace } from "./MiniFace";
import { OldView } from "./OldView";
import { ScreenCrumb } from "./ScreenCrumb";
import { ScreenHeadSlot } from "./ScreenHead";
import { ScreenTabRow } from "./ScreenTabRow";
import { hasScaffold, inProduction } from "./scaffold/surfaces";
import { scaffoldEnabled } from "./scaffold-flag";
import { linkTo } from "./scaffold-links";
import type { Place } from "./screen";
import {
	DESK_TABS,
	HOME_TABS,
	isHomeKind,
	screenWords,
	tabOf,
} from "./screenTabs";
import type { DeskLayout } from "./useDeskLayout";

/**
 * The lead's screen (right): the folder tabs with lean in at the end of their
 * row, the head (the way back on a detail, then what this is), and the page.
 *
 * The tabs are the one way to switch screens: every page of the desk is a tab,
 * and "More" appears only when they do not fit (`ScreenTabRow`). They are links,
 * so open in a new tab works. There are no Back and Forward buttons: the
 * browser's do that, and so do Alt+Left and Alt+Right.
 *
 * On a phone the screen is a sheet over the conversation with a 54px strip on
 * top (the lead's face and its latest line); tapping the strip lowers it.
 */
export function ScreenFrame({
	place,
	deskTab,
	layout,
	crumb,
	onBack,
	navigate,
	notFound,
	line,
}: {
	place: Place;
	deskTab: DeskTab | undefined;
	layout: DeskLayout;
	/** The way back from a detail screen; `null` on a tab screen. */
	crumb: Crumb | null;
	onBack: () => void;
	navigate: (to: string) => void;
	notFound?: ReactNode;
	/** The lead's latest line, for the phone strip. */
	line: string;
}) {
	const { screen, project } = place;
	const home = isHomeKind(screen.kind) || project === null;
	const words = screenWords(screen);
	const [headSlot, setHeadSlot] = useState<HTMLElement | null>(null);
	const specs = home ? HOME_TABS : DESK_TABS;
	const selected = tabOf(screen.kind);

	const tabs: TabItem[] = specs.map((t) => ({
		id: t.id,
		label: t.label,
		href: withBase(linkTo(t.screen, project)),
	}));
	const onTab = (id: string) => {
		const spec = specs.find((t) => t.id === id);
		if (spec) navigate(linkTo(spec.screen, project));
	};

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
				<MiniFace
					state={deskTab?.face ?? "resting"}
					ring={(deskTab?.needs ?? 0) > 0}
					size="m"
				/>
				<span className="dk-screen__line">{line}</span>
				<span className="dk-sr">Back to the conversation</span>
			</button>

			<div className="dk-screen__tabs">
				<ScreenTabRow
					tabs={tabs}
					value={selected}
					onValueChange={onTab}
					label={
						home || project === null
							? "Pages of Home"
							: `Pages of ${deskFullName(project)}`
					}
					idBase="dk-screen"
					phone={layout.phone}
				/>
				<IconButton
					label="Lean in"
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
			</div>

			<div className="dk-screen__head">
				<div className="dk-screen__title">
					{crumb && project !== null ? (
						<ScreenCrumb crumb={crumb} project={project} onBack={onBack} />
					) : null}
					{/* A screen that draws its own head fills this (`ScreenHeadSlot`). */}
					<div ref={setHeadSlot}>
						{words.kicker ? (
							<p className="dk-screen__kicker">{words.kicker}</p>
						) : null}
						{words.title ? <h1>{words.title}</h1> : null}
					</div>
				</div>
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
								<OldView place={place} />
							</Suspense>
						</div>
					</div>
				) : screen.kind === "plan" && project !== null ? (
					<ScreenHeadSlot.Provider value={headSlot}>
						<PlanScreen project={project} navigate={navigate} screen={screen} />
					</ScreenHeadSlot.Provider>
				) : screen.kind === "since" && project !== null ? (
					<ScreenHeadSlot.Provider value={headSlot}>
						<SinceScreen project={project} navigate={navigate} />
					</ScreenHeadSlot.Provider>
				) : screen.kind === "task" && project !== null ? (
					<ScreenHeadSlot.Provider value={headSlot}>
						<TaskScreen
							key={`${project}:${screen.id}`}
							project={project}
							id={screen.id}
							navigate={navigate}
						/>
					</ScreenHeadSlot.Provider>
				) : screen.kind === "spend" && project !== null ? (
					<ScreenHeadSlot.Provider value={headSlot}>
						<SpendScreen
							key={project}
							scope={{ project }}
							navigate={navigate}
						/>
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
