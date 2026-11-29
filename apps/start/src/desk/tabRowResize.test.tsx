import { describe, expect, test } from "bun:test";
import * as React from "react";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { ScreenTabRow } from "./shell/ScreenTabRow";

/**
 * The tab row through a run of resizes, with the real component and no browser.
 * It once stopped offering More after a trip through the phone layout: it kept
 * measuring a copy of the row that was no longer in the page, which reads zero.
 *
 * What stands in for the browser, and no more than this: React's hooks (run by a
 * small dispatcher: layout effects, then effects, until nothing changes), the
 * two elements the row measures (a node that has left the page measures zero,
 * like a real one) and a ResizeObserver that reports a changed size. The same
 * run in real Chrome, with real input and layout, is `bun run check:header`.
 */

const TABS = [
	"Plan",
	"Board",
	"Timeline",
	"Docs",
	"Repo",
	"Spending",
	"Since you left",
	"Triggers",
	"The lead’s notebook",
	"Desk settings",
].map((label, i) => ({ id: `t${i}`, label }));

const widthOfLabel = (label: string) => 30 + label.length * 7;
const MORE_WIDTH = 62;

/** A tab or More: all the row does to one is set whether it shows. */
interface FakeItem {
	hidden: boolean;
}

/** The scrolling list of tabs, with the elements the row paints. */
const fakeList = () => {
	const items: FakeItem[] = TABS.map(() => ({ hidden: false }));
	return {
		items,
		dataset: {} as Record<string, string>,
		scrollLeft: 0,
		clientWidth: 0,
		scrollWidth: 0,
		querySelectorAll: () => items,
		querySelector: () => null,
	};
};

interface FakeNode {
	attached: boolean;
	dataset: Record<string, string>;
	size(): number;
	getBoundingClientRect(): { width: number; left: number };
	children: { getBoundingClientRect(): { width: number } }[];
}

class World {
	pane = 0;
	phone = false;
	private readonly observers = new Set<FakeObserver>();

	node(kind: "row" | "copy"): FakeNode {
		const node: FakeNode = {
			attached: true,
			dataset: {},
			size: () =>
				!node.attached
					? 0
					: kind === "row"
						? this.pane
						: TABS.reduce((n, t) => n + widthOfLabel(t.label), MORE_WIDTH),
			getBoundingClientRect: () => ({ width: node.size(), left: 0 }),
			children:
				kind === "copy"
					? [...TABS.map((t) => widthOfLabel(t.label)), MORE_WIDTH].map(
							(w) => ({
								getBoundingClientRect: () => ({
									width: node.attached ? w : 0,
								}),
							}),
						)
					: [],
		};
		return node;
	}

	observerClass() {
		const world = this;
		return class extends FakeObserver {
			constructor(callback: () => void) {
				super(callback);
				world.observers.add(this);
			}
			disconnect() {
				world.observers.delete(this);
			}
		};
	}

	/** Report every observed size that changed, as the browser does after layout. */
	deliver(): boolean {
		let fired = false;
		for (const o of [...this.observers]) {
			let changed = false;
			for (const [node, last] of o.seen)
				if (node.size() !== last) {
					o.seen.set(node, node.size());
					changed = true;
				}
			if (changed) {
				fired = true;
				o.callback();
			}
		}
		return fired;
	}
}

class FakeObserver {
	readonly seen = new Map<FakeNode, number>();
	constructor(readonly callback: () => void) {}
	observe(node: FakeNode) {
		this.seen.set(node, node.size());
	}
}

type Ref = ((node: unknown) => void) | { current: unknown };
type Deps = readonly unknown[] | undefined;
const same = (a: Deps, b: Deps) =>
	!!a && !!b && a.length === b.length && a.every((x, i) => Object.is(x, b[i]));

interface Effect {
	deps: Deps;
	cleanup?: (() => void) | undefined;
	run?: (() => unknown) | undefined;
	layout: boolean;
}

const internals = (
	React as unknown as {
		__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: {
			H: unknown;
		};
	}
).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;

/** One mounted `ScreenTabRow`. */
function mountRow(world: World) {
	const slots: unknown[] = [];
	let at = 0;
	let dirty = true;
	let tree: ReactNode = null;
	const refs = new Map<"row" | "copy", { ref: Ref; node: FakeNode }>();
	const list = fakeList();
	// the markup says `hidden` on More; from there on it is painted
	const moreButton: FakeItem = { hidden: true };

	/** The row's children as React drew them: the tabs, and More's menu. */
	const drawn = () => {
		const children = (
			(tree as ReactElement).props as { children: ReactNode[] }
		).children.filter(isValidElement) as ReactElement<{
			tabs?: { label: string }[];
			listRef?: Ref;
			items?: { label: string }[];
			trigger?: ReactElement<{ ref?: Ref }>;
		}>[];
		const tabs = children.find((c) => c.props.tabs);
		const menu = children.find((c) => c.props.items);
		if (!tabs || !menu) throw new Error("the row lost its tabs or More");
		return { tabs: tabs.props, menu: menu.props };
	};

	const slot = <T,>(make: () => T): T => {
		const i = at++;
		if (i >= slots.length) slots[i] = make();
		return slots[i] as T;
	};
	const effect = (layout: boolean) => (run: () => unknown, deps: Deps) => {
		const e = slot<Effect>(() => ({ deps: undefined, layout }));
		if (!same(e.deps, deps)) {
			e.deps = deps;
			e.run = run;
		}
	};
	const dispatcher = {
		useState(initial: unknown) {
			const s = slot(() => {
				const state = {
					value: typeof initial === "function" ? initial() : initial,
					set(next: unknown) {
						const value = typeof next === "function" ? next(state.value) : next;
						if (Object.is(value, state.value)) return;
						state.value = value;
						dirty = true;
					},
				};
				return state;
			});
			return [s.value, s.set];
		},
		useRef: (initial: unknown) => slot(() => ({ current: initial })),
		useCallback(fn: unknown, deps: Deps) {
			const c = slot(() => ({ fn, deps }));
			if (!same(c.deps, deps)) Object.assign(c, { fn, deps });
			return c.fn;
		},
		useLayoutEffect: effect(true),
		useEffect: effect(false),
	};

	const setRef = (ref: Ref, value: unknown) => {
		if (typeof ref === "function") ref(value);
		else ref.current = value;
	};
	/** Attach and detach the two measured elements as the new tree has them. */
	const commit = () => {
		const found = new Map<"row" | "copy", Ref>();
		const walk = (el: ReactNode) => {
			if (Array.isArray(el)) return el.forEach(walk);
			if (!isValidElement(el)) return;
			const props = el.props as {
				className?: string;
				children?: ReactNode;
				ref?: Ref;
			};
			const kind =
				props.className === "dk-tabrow"
					? "row"
					: props.className === "dk-tabrow__measure"
						? "copy"
						: null;
			if (kind && props.ref) found.set(kind, props.ref);
			if (typeof el.type === "string") walk(props.children);
		};
		walk(tree);
		const { tabs, menu } = drawn();
		if (tabs.listRef) setRef(tabs.listRef, list);
		if (menu.trigger?.props.ref) setRef(menu.trigger.props.ref, moreButton);
		for (const [kind, held] of refs)
			if (!found.has(kind)) {
				held.node.attached = false;
				setRef(held.ref, null);
				refs.delete(kind);
			}
		for (const [kind, ref] of found) {
			const held = refs.get(kind);
			if (held?.ref === ref) continue;
			const node = held?.node ?? world.node(kind);
			if (held) setRef(held.ref, null);
			refs.set(kind, { ref, node });
			setRef(ref, node);
		}
	};
	const runEffects = (layout: boolean) => {
		for (const s of slots) {
			const e = s as Effect;
			if (!e || e.layout !== layout || !e.run) continue;
			const run = e.run;
			e.run = undefined;
			e.cleanup?.();
			const cleanup = run();
			e.cleanup =
				typeof cleanup === "function" ? (cleanup as () => void) : undefined;
		}
	};

	/** Render, commit, run effects and deliver sizes until all is still. */
	const settle = () => {
		for (let i = 0; i < 40; i++) {
			if (dirty) {
				dirty = false;
				at = 0;
				const before = internals.H;
				internals.H = dispatcher;
				try {
					tree = ScreenTabRow({
						tabs: TABS,
						value: "t0",
						onValueChange: () => {},
						label: "Pages",
						idBase: "x",
						phone: world.phone,
					});
				} finally {
					internals.H = before;
				}
				commit();
				runEffects(true);
				runEffects(false);
				continue;
			}
			if (!world.deliver()) return;
		}
		throw new Error("the tab row never settled");
	};

	/** What the row shows now: the tabs that are not hidden, and what is in More if More is there. */
	const shows = () => {
		const { tabs, menu } = drawn();
		const all = tabs.tabs ?? [];
		const row = all.filter((_, i) => !list.items[i]?.hidden);
		const items = (menu.items ?? []).map((t) => t.label);
		// More is there exactly when it has something to hold, and holds exactly what is hidden
		expect(moreButton.hidden).toBe(items.length === 0);
		expect(items).toEqual(
			all.filter((_, i) => list.items[i]?.hidden).map((t) => t.label),
		);
		return { row: row.map((t) => t.label), more: items };
	};

	return {
		resize(pane: number, phone: boolean) {
			world.pane = pane;
			if (phone !== world.phone) dirty = true;
			world.phone = phone;
			settle();
			return shows();
		},
	};
}

function withBrowser<T>(world: World, run: () => T): T {
	const g = globalThis as { ResizeObserver?: unknown };
	const before = g.ResizeObserver;
	g.ResizeObserver = world.observerClass();
	try {
		return run();
	} finally {
		g.ResizeObserver = before;
	}
}

const STEPS = [
	["desktop", 780, false],
	["phone", 358, true],
	["desktop again", 780, false],
	["wide", 2000, false],
	["narrow", 520, false],
	["phone again", 358, true],
	["wide from the phone", 2000, false],
	["narrow once more", 520, false],
] as const;

describe("the screen's tab row through resizes", () => {
	test("after every resize it is the row a fresh load at that size draws", () => {
		const one = new World();
		const row = withBrowser(one, () => {
			const mounted = mountRow(one);
			return STEPS.map(([, pane, phone]) => mounted.resize(pane, phone));
		});
		for (const [i, [name, pane, phone]] of STEPS.entries()) {
			const world = new World();
			world.phone = phone;
			const fresh = withBrowser(world, () =>
				mountRow(world).resize(pane, phone),
			);
			expect(row[i], name).toEqual(fresh);
		}
	});

	test("More comes back after the phone, and goes when everything fits", () => {
		const world = new World();
		const seen = withBrowser(world, () => {
			const mounted = mountRow(world);
			return STEPS.map(([name, pane, phone]) => ({
				name,
				...mounted.resize(pane, phone),
			}));
		});
		const by = new Map(seen.map((s) => [s.name as string, s]));
		for (const name of [
			"desktop",
			"desktop again",
			"narrow",
			"narrow once more",
		]) {
			expect(by.get(name)?.more.length, name).toBeGreaterThan(0);
			expect(
				[...(by.get(name)?.row ?? []), ...(by.get(name)?.more ?? [])].sort(),
				name,
			).toEqual(TABS.map((t) => t.label).sort());
		}
		for (const name of [
			"phone",
			"wide",
			"phone again",
			"wide from the phone",
		]) {
			expect(by.get(name)?.more, name).toEqual([]);
			expect(by.get(name)?.row.length, name).toBe(TABS.length);
		}
	});
});
