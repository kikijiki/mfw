import { ChevronDown } from "lucide-react";
import {
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { Menu } from "../ui/Menu";
import { type TabItem, Tabs } from "../ui/Tabs";
import { scrollEdges } from "./deskStrip";
import { isResizing, onResizeEnd } from "./resizing";
import { createRowSync, paintRow } from "./rowSync";
import {
	nextMeasure,
	type RowMeasure,
	revealScroll,
	rowFit,
	type TabFit,
	tabKeyTarget,
} from "./tabFit";

/** The width of the edge fade on the phone's scrolling row (shell.css). */
const FADE = 28;
const ROLE_TAB = '[role="tab"]';

/**
 * The screen's folder tabs: every page of the desk, in one row. "More" appears
 * only when they physically do not fit the pane, and holds exactly the ones
 * that do not (`fitTabs`); the selected tab is never in it. On a phone there is
 * no More: the row scrolls sideways, fades at an edge with tabs beyond it, and
 * keeps the selected tab in view.
 *
 * Every tab and More are always in the markup; which of them show is written
 * onto the elements as the width is read (`rowSync.ts`), so a drag of the
 * divider keeps the row right in every frame without drawing it in React.
 *
 * Widths are measured from a hidden copy of the row, so a tab that is in More
 * still has a size and nothing depends on what is drawn now. The copy stays for
 * as long as the row does, at every width, and is watched together with the pane,
 * so any later resize or zoom is measured again. Before the first measure (and
 * in the server's HTML) on a desktop width the row is not painted
 * (`data-measured`, shell.css): no flash of a row that does not fit.
 */
export function ScreenTabRow({
	tabs,
	value,
	onValueChange,
	label,
	idBase,
	phone,
}: {
	tabs: readonly TabItem[];
	value: string;
	onValueChange: (id: string) => void;
	label: string;
	idBase: string;
	phone: boolean;
}) {
	// The measured elements are state, so the watch always follows the ones that are there now.
	const [box, setBox] = useState<HTMLDivElement | null>(null);
	const [copy, setCopy] = useState<HTMLDivElement | null>(null);
	const list = useRef<HTMLDivElement>(null);
	const more = useRef<HTMLButtonElement>(null);
	const [mounted, setMounted] = useState(false);
	// The newest reading. Not state: the row follows it on the elements, and React draws again only when `rowSync` says so.
	const measure = useRef<RowMeasure | null>(null);
	const [, setDrawn] = useState(0);
	const names = tabs.map((t) => t.label).join("\n");

	const selected = tabs.some((t) => t.id === value) ? value : tabs[0]?.id;
	const active = tabs.findIndex((t) => t.id === selected);
	const now = useRef({ phone, count: tabs.length, active });
	now.current = { phone, count: tabs.length, active };
	const fitNow = useCallback(
		() => rowFit({ measure: measure.current, ...now.current }),
		[],
	);
	const paint = useCallback((fit: TabFit | null) => {
		paintRow(
			Array.from(list.current?.querySelectorAll<HTMLElement>(ROLE_TAB) ?? []),
			more.current,
			fit,
		);
	}, []);
	const [sync] = useState(() =>
		createRowSync({
			current: fitNow,
			paint,
			commit: () => setDrawn((n) => n + 1),
			resizing: isResizing,
		}),
	);
	useEffect(() => onResizeEnd(() => sync.settled()), [sync]);

	const edges = useCallback(() => {
		const n = list.current;
		if (!n) return;
		const e = scrollEdges(n.scrollLeft, n.clientWidth, n.scrollWidth);
		n.dataset.fadeStart = e.start ? "true" : "false";
		n.dataset.fadeEnd = e.end ? "true" : "false";
	}, []);
	// Keep the selected tab in view where the row scrolls (the phone). The row's own scroll only: `scrollIntoView` would also move what holds the sheet.
	const reveal = useCallback(() => {
		const n = list.current;
		const tab = n?.querySelector<HTMLElement>('[aria-selected="true"]');
		if (n && tab) {
			const from =
				tab.getBoundingClientRect().left -
				n.getBoundingClientRect().left +
				n.scrollLeft;
			n.scrollLeft = revealScroll(
				n.scrollLeft,
				n.clientWidth,
				from,
				tab.offsetWidth,
				FADE,
			);
		}
		edges();
	}, [edges]);

	// A layout effect, so the copy is measured before the first paint in the browser.
	useLayoutEffect(() => setMounted(true), []);

	// Whatever React drew, the elements show the newest fit (the selection may have moved).
	useLayoutEffect(() => {
		const fit = fitNow();
		paint(fit);
		sync.rendered(fit);
		if (box) box.dataset.measured = String(measure.current !== null);
	});

	// biome-ignore lint/correctness/useExhaustiveDependencies: another set of tabs is another measure
	useLayoutEffect(() => {
		if (!box || !copy) return;
		const read = () => {
			// Exact widths: rounding each up would lose a tab's worth of room a pixel at a time.
			const sizes = Array.from(
				copy.children,
				(el) => el.getBoundingClientRect().width,
			);
			const was = measure.current;
			measure.current = nextMeasure(was, {
				widths: sizes.slice(0, -1),
				more: sizes.at(-1) ?? 0,
				available: box.getBoundingClientRect().width,
			});
			if (measure.current === was || measure.current === null) return;
			box.dataset.measured = "true";
			sync.measured();
			reveal();
		};
		read();
		if (typeof ResizeObserver === "undefined") return;
		// The pane's width (the window, leaning in, or the divider), and the labels' own (a font arriving).
		// The observer runs after layout and before paint, so the row is right in the very frame the pane changed: a frame late would show the old tabs cut off by the narrower pane.
		const watch = new ResizeObserver(read);
		watch.observe(box);
		watch.observe(copy);
		return () => watch.disconnect();
	}, [box, copy, names]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: the selection and the phone layout are the triggers (a new width reveals from `read`)
	useEffect(reveal, [selected, phone, reveal]);

	const fit = fitNow();
	const row = fit ? fit.shown.flatMap((i) => tabs[i] ?? []) : tabs;
	const hidden = fit ? fit.overflow.flatMap((i) => tabs[i] ?? []) : [];

	const onMoreKey = (key: string): boolean => {
		const to = tabKeyTarget(key, row.length, row.length, true);
		const next = typeof to === "number" ? row[to] : undefined;
		if (!next) return false;
		onValueChange(next.id);
		list.current
			?.querySelector<HTMLElement>(`#${CSS.escape(`${idBase}-tab-${next.id}`)}`)
			?.focus();
		return true;
	};

	return (
		// `data-measured` and each tab's `hidden` are written on the elements (above), so no render can put back an older row. The server draws "not measured".
		<div className="dk-tabrow" ref={setBox} data-measured={false}>
			<Tabs
				tabs={tabs}
				value={value}
				onValueChange={onValueChange}
				label={label}
				idBase={idBase}
				listRef={list}
				onScroll={edges}
				onMore={hidden.length > 0 ? () => more.current?.focus() : undefined}
			/>
			<Menu
				align="end"
				trigger={
					<button
						type="button"
						ref={more}
						// a constant: from here on the element is painted, never rendered
						hidden
						className="dk-tabrow__more"
						onKeyDown={(e) => {
							if (e.altKey || e.ctrlKey || e.metaKey) return;
							if (onMoreKey(e.key)) e.preventDefault();
						}}
					>
						More
						<span className="dk-sr"> pages</span>
						<ChevronDown size={13} aria-hidden="true" />
					</button>
				}
				items={hidden.map((t) => ({
					id: t.id,
					label: t.label,
					onSelect: () => onValueChange(t.id),
				}))}
			/>
			{mounted ? (
				<div className="dk-tabrow__measure" aria-hidden="true" ref={setCopy}>
					{tabs.map((t) => (
						<span key={t.id} className="dk-tabrow__size">
							{t.label}
						</span>
					))}
					<span className="dk-tabrow__size dk-tabrow__more">
						More
						<ChevronDown size={13} />
					</span>
				</div>
			) : null}
		</div>
	);
}
