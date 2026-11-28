import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { handleKeyDown } from "../../lib/keyboard";
import { useTRPC } from "../../lib/trpc";
import { deskName } from "../lead/deskName";
import { cx } from "../ui/cx";
import { Menu } from "../ui/Menu";
import { Sheet } from "../ui/Sheet";
import { Tip } from "../ui/Tip";
import { useAppearance } from "../ui/useAppearance";
import { DeskLink } from "./DeskLink";
import {
	type DeskStripView,
	deskStripView,
	scrollEdges,
	splitStrip,
} from "./deskStrip";
import { PileIcon, PlusIcon, SearchIcon } from "./icons";
import { MiniFace, RoomDots } from "./MiniFace";
import { linkTo } from "./scaffold-links";

/** Opens Find or ask. The palette owns its open state behind ⌘K; press the key for it. */
function openFind() {
	handleKeyDown(
		new KeyboardEvent("keydown", { key: "k", ctrlKey: true, metaKey: true }),
	);
}

/**
 * The strip's data: four reads the shell already shares (`system.projects`,
 * `brain.states`, `runs.active`, `inbox.list`), each once, kept current by the
 * live channel. Nothing here opens a stream or reads a transcript.
 */
export function useDeskStrip(): DeskStripView {
	const trpc = useTRPC();
	const projects = useQuery({
		...trpc.system.projects.queryOptions(),
		staleTime: 5 * 60_000,
	});
	const brains = useQuery(trpc.brain.states.queryOptions());
	const runs = useQuery(trpc.runs.active.queryOptions());
	const inbox = useQuery(trpc.inbox.list.queryOptions());
	return deskStripView({
		projects: projects.data,
		brains: brains.data,
		runs: runs.data,
		inbox: inbox.data?.items,
	});
}

export interface ChromeProps {
	/** The desk the owner is at; `null` at Home. */
	project: string | null;
	/** Is Home (or one of its screens) the place? */
	atHome: boolean;
	view: DeskStripView;
	navigate: (to: string) => void;
	onAddDesk: () => void;
}

/**
 * The one bar that is always there: Home, a tab for every desk with its lead's
 * face (a desk that waits on you shows its face with the warm ring: a shape,
 * not a filled red number; the count is on the pile and in the words read out), Find or ask, the notes count, the Lamp and "I'm in a meeting". No
 * sidebar, no settings gear: those are reached from Home and the screen's tabs.
 *
 * On a phone it stays ONE row: Home, the desks as faces (the current one keeps
 * its name), Find, the pile and "Meeting". The Lamp switch moves into the
 * lead's face menu there, so nothing is lost and nothing needs a second row.
 */
export function ChromeView({
	project,
	atHome,
	view,
	navigate,
	onAddDesk,
}: ChromeProps) {
	const appearance = useAppearance();
	const [meeting, setMeeting] = useState(false);
	const { shown, folded } = splitStrip(view.tabs, project);
	const lamp = appearance.resolved === "lamp";
	const toggleLight = () => appearance.setLight(lamp ? "day" : "lamp");
	const home = linkTo({ kind: "home" }, null);
	const names = view.tabs.map((t) => t.project);

	// The tab row scrolls; it fades at an edge with more tabs beyond it, and keeps the desk
	// you are at in view (on a phone it is also ordered first).
	const row = useRef<HTMLElement>(null);
	const edges = useCallback(() => {
		const n = row.current;
		if (!n) return;
		const e = scrollEdges(n.scrollLeft, n.clientWidth, n.scrollWidth);
		n.dataset.fadeStart = e.start ? "true" : "false";
		n.dataset.fadeEnd = e.end ? "true" : "false";
	}, []);
	// biome-ignore lint/correctness/useExhaustiveDependencies: re-run when the desks or the current one change
	useEffect(() => {
		row.current
			?.querySelector<HTMLElement>('[data-current="true"]')
			?.scrollIntoView?.({ inline: "nearest", block: "nearest" });
		edges();
		window.addEventListener("resize", edges);
		return () => window.removeEventListener("resize", edges);
	}, [project, view.tabs.length, edges]);

	return (
		<header className="dk-chrome">
			<DeskLink to={home} navigate={navigate} className="dk-chrome__brand">
				mfw
			</DeskLink>

			<nav
				ref={row}
				className="dk-chrome__desks"
				aria-label="Desks"
				onScroll={edges}
			>
				<DeskLink
					to={home}
					navigate={navigate}
					className="dk-desktab dk-desktab--home"
					aria-current={atHome ? "page" : undefined}
				>
					<RoomDots />
					<span className="dk-desktab__name">Home</span>
				</DeskLink>
				{shown.map((t) => (
					<DeskLink
						key={t.project}
						to={linkTo({ kind: "plan" }, t.project)}
						navigate={navigate}
						className="dk-desktab"
						data-current={t.project === project ? "true" : undefined}
						aria-current={t.project === project && !atHome ? "page" : undefined}
					>
						<MiniFace state={t.face} size="s" />
						<span className="dk-desktab__name">
							{deskName(t.project, names)}
						</span>
						<span className="dk-sr">
							{deskName(t.project, names) === t.project
								? ""
								: ` (${t.project})`}
							{`, ${t.label}`}
						</span>
					</DeskLink>
				))}
				{folded.length > 0 ? (
					<Menu
						trigger={
							<button type="button" className="dk-desktab dk-desktab--more">
								<RoomDots />
								<span className="dk-desktab__name">{folded.length} more</span>
							</button>
						}
						items={folded.map((t) => ({
							id: t.project,
							label: deskName(t.project, names),
							hint: t.label,
							onSelect: () => navigate(linkTo({ kind: "plan" }, t.project)),
						}))}
					/>
				) : null}
				<Tip label="New desk" side="bottom">
					<button
						type="button"
						className="dk-desktab dk-desktab--add"
						aria-label="New desk"
						onClick={onAddDesk}
					>
						<PlusIcon />
					</button>
				</Tip>
			</nav>

			<div className="dk-chrome__actions">
				<button type="button" className="dk-find" onClick={openFind}>
					<SearchIcon />
					<span className="dk-find__text">Find or ask…</span>
					<kbd className="dk-find__key">⌘K</kbd>
					<span className="dk-sr">(Control K)</span>
				</button>
				{view.needsTotal > 0 ? (
					<DeskLink
						to={home}
						navigate={navigate}
						className="dk-pile"
						data-ring={view.pausesTotal > 0 ? "pause" : undefined}
						aria-label={`${view.needsTotal} ${view.needsTotal === 1 ? "note" : "notes"} waiting${view.pausesTotal > 0 ? ", with a spending pause" : ""}`}
					>
						<PileIcon />
						<span>{view.needsTotal}</span>
					</DeskLink>
				) : null}
				<button
					type="button"
					className={cx("dk-chrome__plain", "dk-chrome__wide--lamp")}
					aria-pressed={lamp}
					onClick={toggleLight}
				>
					{lamp ? "Daylight" : "Lamp"}
				</button>
				<button
					type="button"
					className="dk-chrome__pill"
					onClick={() => setMeeting(true)}
				>
					<span className="dk-chrome__long">I’m in a meeting</span>
					<span className="dk-chrome__short">Meeting</span>
				</button>
			</div>

			<Sheet
				open={meeting}
				onOpenChange={setMeeting}
				kicker="Not built yet"
				title="Meeting mode"
				description="One calm sentence on a dim screen, safe to leave open in a meeting. It arrives in a later step; nothing is hidden or paused by this button yet."
			/>
		</header>
	);
}

/** The chrome with its data. */
export function Chrome(props: Omit<ChromeProps, "view">) {
	return <ChromeView {...props} view={useDeskStrip()} />;
}
