import {
	type FocusEvent,
	type KeyboardEvent,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import { Menu } from "../ui/Menu";
import { Tip } from "../ui/Tip";
import { DeskLink } from "./DeskLink";
import { DESK_LIST_CHARS, deskFullName, deskLabel } from "./deskLabel";
import {
	type DeskTab,
	desksOutOfView,
	deskWaits,
	scrollEdges,
	stripOverflows,
	stripReveal,
} from "./deskStrip";
import { PlusIcon } from "./icons";
import { MiniFace, RoomDots } from "./MiniFace";
import { linkTo } from "./scaffold-links";
import { tabKeyTarget } from "./tabFit";

/** The space between More and its neighbour, at most (shell.css `.dk-strip`). */
const GAP = 4;
/** The row's edge fade as the stylesheet has it now: narrower on a phone. */
const fadeOf = (row: HTMLElement): number | undefined =>
	Number.parseFloat(getComputedStyle(row).getPropertyValue("--dk-fade")) ||
	undefined;
/** Home's stop in the strip's keys; never a project name (those cannot be empty). */
const HOME = "";
const MAIN_ID = "dk-desk-main";

/** What the strip does not show right now. `over: false` is "everything fits": no More. */
interface StripOut {
	over: boolean;
	projects: readonly string[];
}
const NOTHING_OUT: StripOut = { over: false, projects: [] };

/**
 * The desks across the top. Home is first and stays put; then every desk, in
 * the host's order, in one row. When they all fit, that is all. When they do
 * not, the row scrolls sideways, fades at an edge with desks beyond it, keeps
 * the desk you are at in view, and "More desks" lists the ones that are not in
 * view, each with its lead's face (a waiting one keeps its ring, and More
 * shows it too, so a lead that waits is never out of sight). "New desk" is
 * after the row and never scrolls away.
 *
 * It is a tab list: one Tab stop, Left and Right move between the desks (and
 * wrap), Home and End jump to Home and the last desk, Enter or Space goes there.
 * Moving does not select: each desk is a page of its own to load.
 */
export function DeskStrip({
	tabs,
	project,
	atHome,
	navigate,
	onAddDesk,
	listed = true,
}: {
	/** Have the desks been read? */
	listed?: boolean;
	tabs: readonly DeskTab[];
	/** The desk the owner is at; `null` at Home or at no desk there is. */
	project: string | null;
	atHome: boolean;
	navigate: (to: string) => void;
	onAddDesk: () => void;
}) {
	const scroller = useRef<HTMLDivElement>(null);
	const more = useRef<HTMLButtonElement>(null);
	const [out, setOut] = useState<StripOut>(NOTHING_OUT);
	const names = tabs.map((t) => t.project);
	const current = !atHome && names.includes(project ?? "") ? project : null;
	const selected = current ?? HOME;
	// The one Tab stop: the desk that has the focus, else the one you are at.
	const [focused, setFocused] = useState<string | null>(null);
	const stop = focused ?? selected;

	// An entry in the page says which desk it is by its place in the list: the name itself is not written into an attribute of ours.
	const desks = useRef(names);
	desks.current = names;
	const entry = (project: string) =>
		scroller.current?.querySelector<HTMLElement>(
			`[data-desk="${desks.current.indexOf(project)}"]`,
		);
	/** A desk's place in the scrolling row, from the row's own start. */
	const boxOf = useCallback((el: HTMLElement) => {
		const row = scroller.current as HTMLDivElement;
		const r = el.getBoundingClientRect();
		return {
			project: desks.current[Number(el.dataset.desk)] ?? "",
			left: r.left - row.getBoundingClientRect().left + row.scrollLeft,
			width: r.width,
		};
	}, []);

	/** Fades and More, from what the row shows now. React hears of it only when More's list changes. */
	const read = useCallback(() => {
		const row = scroller.current;
		if (!row) return;
		const edges = scrollEdges(row.scrollLeft, row.clientWidth, row.scrollWidth);
		row.dataset.fadeStart = String(edges.start);
		row.dataset.fadeEnd = String(edges.end);
		// Asked of the desks at their full width: where the row overflows the current desk's name may be cut (shell.css), and what was cut still counts, or the cut itself would take More away and give it back for ever.
		const name = row.querySelector<HTMLElement>(
			'[data-current="true"] .dk-desktab__name',
		);
		const cut = name ? Math.max(0, name.scrollWidth - name.clientWidth) : 0;
		const over = stripOverflows({
			content: row.scrollWidth + cut,
			visible: row.clientWidth,
			moreSpace: more.current ? more.current.offsetWidth + GAP : 0,
		});
		row.dataset.over = String(over);
		const projects = over
			? desksOutOfView(
					Array.from(row.querySelectorAll<HTMLElement>("[data-desk]"), boxOf),
					{
						scrollLeft: row.scrollLeft,
						width: row.clientWidth,
						content: row.scrollWidth,
					},
					fadeOf(row),
				)
			: [];
		setOut((was) =>
			was.over === over && was.projects.join("\n") === projects.join("\n")
				? was
				: { over, projects },
		);
	}, [boxOf]);

	const reveal = useCallback(
		(el: HTMLElement | null | undefined) => {
			const row = scroller.current;
			if (!row || !el || el.dataset.desk === undefined) return;
			const box = boxOf(el);
			row.scrollLeft = stripReveal(
				row.scrollLeft,
				row.clientWidth,
				box.left,
				box.width,
				row.scrollWidth,
				fadeOf(row),
			);
		},
		[boxOf],
	);
	/** The desk to keep in view: the one with the keyboard's focus, else the one you are at. */
	const revealKept = useCallback(() => {
		const row = scroller.current;
		// a desk's, not the row's own (a click in a gap of it)
		const focus = row?.contains(document.activeElement)
			? (document.activeElement as HTMLElement).closest<HTMLElement>(
					"[data-desk]",
				)
			: null;
		reveal(focus ?? row?.querySelector<HTMLElement>('[data-current="true"]'));
	}, [reveal]);
	// Is the row still keeping that desk in view? Not once the owner has scrolled it by hand: nothing pulls it back until another desk is theirs or the bar changes width.
	const follow = useRef(true);
	const letGo = () => {
		follow.current = false;
	};
	const bar = useRef<HTMLElement>(null);

	// Any change of room (the window, More coming, going or growing a digit, a font arriving, a name or a face changing the width): keep that desk in view, then say what is not.
	const widths = tabs
		.map((t) => `${t.project}:${t.face}:${t.needs > 0}`)
		.join("\n");
	// biome-ignore lint/correctness/useExhaustiveDependencies: other desks or another current one are other widths to watch
	useEffect(() => {
		const row = scroller.current;
		if (!row) return;
		const fit = () => {
			if (follow.current) revealKept();
			read();
		};
		follow.current = true;
		fit();
		if (typeof ResizeObserver === "undefined") return;
		const watch = new ResizeObserver(fit);
		watch.observe(row);
		for (const el of Array.from(row.children)) watch.observe(el);
		let wide = bar.current?.clientWidth;
		const outer = new ResizeObserver(() => {
			if (bar.current?.clientWidth === wide) return;
			wide = bar.current?.clientWidth;
			follow.current = true;
			fit();
		});
		if (bar.current) outer.observe(bar.current);
		return () => {
			watch.disconnect();
			outer.disconnect();
		};
	}, [widths, current, revealKept, read]);

	const frame = useRef(0);
	useEffect(() => () => cancelAnimationFrame(frame.current), []);
	const onScroll = () => {
		frame.current ||= requestAnimationFrame(() => {
			frame.current = 0;
			read();
		});
	};

	const order = [HOME, ...names];
	const onKeyDown = (e: KeyboardEvent<HTMLElement>, at: string) => {
		if (e.altKey || e.ctrlKey || e.metaKey) return;
		if (e.key === " ") {
			e.preventDefault();
			e.currentTarget.click();
			return;
		}
		const to = tabKeyTarget(e.key, order.indexOf(at), order.length, false);
		if (typeof to !== "number") return;
		e.preventDefault();
		const next = order[to] ?? HOME;
		const el =
			next === HOME
				? e.currentTarget
						.closest(".dk-strip__list")
						?.querySelector<HTMLElement>(".dk-desktab--home")
				: entry(next);
		follow.current = true;
		el?.focus({ preventScroll: true });
		reveal(el);
	};
	const onBlur = (e: FocusEvent<HTMLElement>) => {
		if (!e.currentTarget.contains(e.relatedTarget as Node | null))
			setFocused(null);
	};
	const tabProps = (at: string) => ({
		role: "tab" as const,
		"aria-selected": at === selected && (at !== HOME || atHome),
		"aria-controls": MAIN_ID,
		tabIndex: stop === at ? 0 : -1,
		onFocus: () => setFocused(at),
		onKeyDown: (e: KeyboardEvent<HTMLElement>) => onKeyDown(e, at),
	});

	const hidden = out.projects.flatMap(
		(p) => tabs.find((t) => t.project === p) ?? [],
	);
	const waiting = hidden.filter(deskWaits);

	return (
		<nav ref={bar} className="dk-strip" aria-label="Desks">
			<div
				className="dk-strip__list"
				role="tablist"
				aria-label="Desks"
				aria-orientation="horizontal"
				onBlur={onBlur}
			>
				<DeskLink
					{...tabProps(HOME)}
					to={linkTo({ kind: "home" }, null)}
					navigate={navigate}
					className="dk-desktab dk-desktab--home"
					aria-current={atHome ? "page" : undefined}
				>
					<RoomDots />
					<span className="dk-desktab__name">Home</span>
				</DeskLink>
				<div
					ref={scroller}
					className="dk-chrome__desks"
					role="presentation"
					// Not a Tab stop of its own: a browser makes a scroll box one when nothing in it can be tabbed to, which is so whenever the strip's one stop is Home.
					tabIndex={-1}
					onScroll={onScroll}
					onWheel={letGo}
					onTouchStart={letGo}
				>
					{tabs.map((t, i) => {
						const name = deskLabel(t.project, names);
						const full = deskFullName(t.project);
						return (
							<DeskLink
								key={t.project}
								{...tabProps(t.project)}
								to={linkTo({ kind: "plan" }, t.project)}
								navigate={navigate}
								className="dk-desktab"
								data-desk={i}
								data-current={t.project === current ? "true" : undefined}
								aria-current={t.project === current ? "page" : undefined}
								// only where the label was cut: the whole name, itself capped
								title={name.endsWith("…") ? full : undefined}
							>
								<MiniFace state={t.face} ring={t.needs > 0} size="s" />
								<span className="dk-desktab__name">{name}</span>
								<span className="dk-sr">
									{name === full ? "" : ` (${full})`}
									{`, ${t.label}`}
								</span>
							</DeskLink>
						);
					})}
				</div>
			</div>
			{out.over && hidden.length > 0 ? (
				<Menu
					align="end"
					trigger={
						<button
							type="button"
							ref={more}
							className="dk-desktab dk-desktab--more"
							data-waiting={waiting.length > 0 ? "" : undefined}
						>
							{waiting.length > 0 ? (
								<MiniFace state="waiting" size="s" />
							) : null}
							<span className="dk-desktab__count" aria-hidden="true">
								+{hidden.length}
								<span className="dk-desktab__word"> more</span>
							</span>
							<span className="dk-sr">
								{`More desks: ${hidden.length} not in view${waiting.length > 0 ? `, ${waiting.length} waiting for you` : ""}`}
							</span>
						</button>
					}
					items={hidden.map((t) => ({
						id: t.project,
						label: deskLabel(t.project, names, DESK_LIST_CHARS),
						hint: t.label,
						icon: <MiniFace state={t.face} ring={t.needs > 0} size="s" />,
						onSelect: () => navigate(linkTo({ kind: "plan" }, t.project)),
					}))}
				/>
			) : null}
			<Tip label="New desk" side="bottom">
				<button
					type="button"
					className="dk-desktab dk-desktab--add"
					// Until the desks are read it is not where it will be: not drawn, so it does not jump across the bar when they come.
					data-wait={listed ? undefined : ""}
					aria-label="New desk"
					onClick={onAddDesk}
				>
					<PlusIcon />
				</button>
			</Tip>
		</nav>
	);
}
