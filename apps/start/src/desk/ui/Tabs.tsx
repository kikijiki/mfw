import {
	type KeyboardEvent,
	type MouseEvent,
	type ReactNode,
	type Ref,
	useRef,
} from "react";
import { tabKeyTarget } from "../shell/tabFit";
import { cx } from "./cx";

export interface TabItem {
	id: string;
	label: string;
	/** A quiet figure after the label ("Board 12"); read as part of the name. */
	count?: number;
	/** Renders the tab as a link, so open-in-new-tab and the status bar work. */
	href?: string;
}

const tabId = (base: string, id: string) => `${base}-tab-${id}`;
const panelId = (base: string, id: string) => `${base}-panel-${id}`;

/**
 * Folder tabs: the screen is a file, and its pages stick up along the top
 * edge (prototype `.wtabs`). This row has no overflow control of its own: when
 * its tabs do not fit it scrolls sideways. The screen's row (`ScreenTabRow`)
 * hands it only the tabs that fit and puts "More" after it; `onMore` lets the
 * arrow keys pass through that button.
 *
 * Keyboard (the WAI-ARIA tabs pattern): Left/Right move between tabs (and
 * wrap), Home/End jump to the ends, and a roving tabindex keeps the row one
 * Tab stop. Moving selects: `onValueChange` is the navigation, so a tab that
 * is a link is followed by the caller's router.
 *
 * `idBase` ties each tab to its panel (`TabPanel`); give each Tabs on a page
 * its own.
 */
export function Tabs({
	tabs,
	value,
	onValueChange,
	label,
	idBase,
	className,
	listRef,
	onScroll,
	onMore,
}: {
	tabs: readonly TabItem[];
	value: string;
	onValueChange: (id: string) => void;
	/** Names the row for assistive tech ("Pages of Retry queue"). */
	label: string;
	idBase: string;
	className?: string;
	/** The scrolling row itself. */
	listRef?: Ref<HTMLDivElement>;
	onScroll?: () => void;
	/** There is a "More" button after the row: an arrow past either end focuses it. */
	onMore?: () => void;
}) {
	const refs = useRef<Record<string, HTMLElement | null>>({});
	const selected = tabs.some((t) => t.id === value) ? value : tabs[0]?.id;

	const onKeyDown = (e: KeyboardEvent, index: number) => {
		// Alt+Left and Alt+Right are the screen's history, not the row's.
		if (e.altKey || e.ctrlKey || e.metaKey) return;
		// A row may hide some of its tabs on the element (the screen's row, `rowSync.ts`): the keys move among those that show.
		const shown = tabs.filter((t) => !refs.current[t.id]?.hidden);
		const from = shown.findIndex((t) => t.id === tabs[index]?.id);
		const to = tabKeyTarget(e.key, from, shown.length, onMore !== undefined);
		if (to === null) return;
		e.preventDefault();
		if (to === "more") return onMore?.();
		const next = shown[to];
		if (!next) return;
		onValueChange(next.id);
		refs.current[next.id]?.focus();
	};
	const onClick = (e: MouseEvent, id: string, link: boolean) => {
		// A modified click on a link is the browser's: new tab, new window.
		if (link && (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0))
			return;
		if (link) e.preventDefault();
		onValueChange(id);
	};

	return (
		<div
			role="tablist"
			aria-label={label}
			aria-orientation="horizontal"
			className={cx("dk-tabs", className)}
			ref={listRef}
			onScroll={onScroll}
		>
			{tabs.map((t, i) => {
				const on = t.id === selected;
				const props = {
					role: "tab" as const,
					id: tabId(idBase, t.id),
					"aria-selected": on,
					"aria-controls": panelId(idBase, t.id),
					tabIndex: on ? 0 : -1,
					onKeyDown: (e: KeyboardEvent) => onKeyDown(e, i),
				};
				const body = (
					<>
						<span>{t.label}</span>
						{t.count !== undefined ? (
							<span className="dk-tabs__count">{t.count}</span>
						) : null}
					</>
				);
				return t.href ? (
					<a
						key={t.id}
						{...props}
						href={t.href}
						ref={(el) => {
							refs.current[t.id] = el;
						}}
						onClick={(e) => onClick(e, t.id, true)}
					>
						{body}
					</a>
				) : (
					<button
						key={t.id}
						{...props}
						type="button"
						ref={(el) => {
							refs.current[t.id] = el;
						}}
						onClick={(e) => onClick(e, t.id, false)}
					>
						{body}
					</button>
				);
			})}
		</div>
	);
}

/** The page a tab opens. Only the selected tab's panel is rendered by the caller. */
export function TabPanel({
	idBase,
	id,
	children,
	className,
}: {
	idBase: string;
	id: string;
	children: ReactNode;
	className?: string;
}) {
	return (
		<div
			role="tabpanel"
			id={panelId(idBase, id)}
			aria-labelledby={tabId(idBase, id)}
			// The WAI-ARIA tabs pattern: a panel with no focusable content of its own is itself a Tab stop.
			// biome-ignore lint/a11y/noNoninteractiveTabindex: see above
			tabIndex={0}
			className={cx("dk-tabpanel", className)}
		>
			{children}
		</div>
	);
}
