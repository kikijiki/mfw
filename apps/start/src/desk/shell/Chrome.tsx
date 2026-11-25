import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { handleKeyDown } from "../../lib/keyboard";
import { useTRPC } from "../../lib/trpc";
import { cx } from "../ui/cx";
import { Menu, type MenuItem } from "../ui/Menu";
import { Sheet } from "../ui/Sheet";
import { Tip } from "../ui/Tip";
import { useAppearance } from "../ui/useAppearance";
import { DeskLink } from "./DeskLink";
import { type DeskStripView, deskStripView, splitStrip } from "./deskStrip";
import { MenuIcon, PileIcon, PlusIcon, SearchIcon } from "./icons";
import { MiniFace } from "./MiniFace";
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
	/** Temporary controls the old shell carried (the global dispatch switch), until their rebuilt home exists. */
	extras?: ReactNode;
}

/**
 * The one bar that is always there: Home, a tab for every desk with its lead's
 * face, Find or ask, the notes count, the Lamp and "I'm in a meeting". No
 * sidebar, no settings gear: those are reached from Home and the screen's tabs.
 *
 * On a phone the desks collapse to faces (the current one keeps its name) and
 * everything but Find sits behind the menu button.
 */
export function ChromeView({
	project,
	atHome,
	view,
	navigate,
	onAddDesk,
	extras,
}: ChromeProps) {
	const appearance = useAppearance();
	const [meeting, setMeeting] = useState(false);
	const { shown, folded } = splitStrip(view.tabs, project);
	const lamp = appearance.resolved === "lamp";
	const toggleLight = () => appearance.setLight(lamp ? "day" : "lamp");
	const home = linkTo({ kind: "home" }, null);

	const phoneMenu: MenuItem[] = [
		{
			id: "home",
			label: "Home",
			onSelect: () => navigate(home),
		},
		{
			id: "capacity",
			label: "Capacity",
			onSelect: () =>
				navigate(linkTo({ kind: "capacity", tab: "overview" }, null)),
		},
		{
			id: "settings",
			label: "Settings",
			onSelect: () => navigate(linkTo({ kind: "settings" }, null)),
		},
		{ id: "sep", separator: true },
		{
			id: "light",
			label: lamp ? "Switch to daylight" : "Switch to the lamp",
			onSelect: toggleLight,
		},
		{
			id: "meeting",
			label: "I'm in a meeting",
			onSelect: () => setMeeting(true),
		},
	];

	return (
		<header className="dk-chrome">
			<DeskLink to={home} navigate={navigate} className="dk-chrome__brand">
				mfw
			</DeskLink>

			<nav className="dk-chrome__desks" aria-label="Desks">
				<DeskLink
					to={home}
					navigate={navigate}
					className="dk-desktab dk-desktab--home"
					aria-current={atHome ? "page" : undefined}
				>
					<span className="dk-room" aria-hidden="true">
						{view.tabs.slice(0, 3).map((t) => (
							<MiniFace key={t.project} state={t.face} size="s" />
						))}
					</span>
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
						<span className="dk-desktab__name">{t.project}</span>
						{t.needs > 0 ? (
							<span className="dk-desktab__n" aria-hidden="true">
								{t.needs}
							</span>
						) : null}
						<span className="dk-sr">{`, ${t.label}`}</span>
					</DeskLink>
				))}
				{folded.length > 0 ? (
					<Menu
						trigger={
							<button type="button" className="dk-desktab dk-desktab--more">
								<span className="dk-room" aria-hidden="true">
									{folded.slice(0, 3).map((t) => (
										<MiniFace key={t.project} state={t.face} size="s" />
									))}
								</span>
								<span className="dk-desktab__name">{folded.length} more</span>
							</button>
						}
						items={folded.map((t) => ({
							id: t.project,
							label: t.project,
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
				{extras}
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
						aria-label={`${view.needsTotal} ${view.needsTotal === 1 ? "note" : "notes"} waiting`}
					>
						<PileIcon />
						<span>{view.needsTotal}</span>
					</DeskLink>
				) : null}
				<button
					type="button"
					className={cx("dk-chrome__plain", "dk-chrome__wide")}
					aria-pressed={lamp}
					onClick={toggleLight}
				>
					{lamp ? "Daylight" : "Lamp"}
				</button>
				<button
					type="button"
					className={cx("dk-chrome__pill", "dk-chrome__wide")}
					onClick={() => setMeeting(true)}
				>
					I'm in a meeting
				</button>
				<span className="dk-chrome__narrow">
					<Menu
						align="end"
						trigger={
							<button
								type="button"
								className="dk-chrome__menu"
								aria-label="Menu"
							>
								<MenuIcon />
							</button>
						}
						items={phoneMenu}
					/>
				</span>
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
