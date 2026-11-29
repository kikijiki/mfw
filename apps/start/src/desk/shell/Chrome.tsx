import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { handleKeyDown } from "../../lib/keyboard";
import { useTRPC } from "../../lib/trpc";
import { cx } from "../ui/cx";
import { Sheet } from "../ui/Sheet";
import { useAppearance } from "../ui/useAppearance";
import { DeskStrip } from "./ChromeStrip";
import { DeskLink } from "./DeskLink";
import { type DeskStripView, deskStripView } from "./deskStrip";
import { PileIcon, SearchIcon } from "./icons";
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
 * face (`DeskStrip`; a desk that waits on you shows its face with the warm
 * ring: a shape, not a filled red number; the count is on the pile and in the
 * words read out), Find or ask, the notes count, the Lamp and "I'm in a
 * meeting". No sidebar, no settings gear: those are reached from Home and the
 * screen's tabs.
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
	const lamp = appearance.resolved === "lamp";
	const toggleLight = () => appearance.setLight(lamp ? "day" : "lamp");
	const home = linkTo({ kind: "home" }, null);

	return (
		<header className="dk-chrome">
			<DeskLink to={home} navigate={navigate} className="dk-chrome__brand">
				mfw
			</DeskLink>

			<DeskStrip
				tabs={view.tabs}
				project={project}
				atHome={atHome}
				navigate={navigate}
				onAddDesk={onAddDesk}
				listed={view.listed}
			/>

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
				) : view.counted === false ? (
					// the count's room, until it is read: the buttons beside it stay put when it comes
					<span className="dk-pile dk-pile--held" aria-hidden="true">
						<PileIcon />
						<span>0</span>
					</span>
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
