/**
 * The gate through a start, with the real component and no browser: what it
 * mounts, what it tells an open desk, and that it never moves the keyboard.
 *
 * What stands in for the browser, and no more than this: React's hooks (run by
 * a small dispatcher, effects after each render, until nothing changes), the
 * network (`fetch`), the page's reload, and one element that holds the
 * keyboard and counts who asks it to take or leave it. The same runs in a real
 * browser are in the work package's report.
 */

import { afterEach, describe, expect, test } from "bun:test";
import type { AppRouter } from "@mfw/api";
import type { StartingView } from "@mfw/daemon/boot-progress";
import { PLAIN } from "@mfw/daemon/lead/plain-errors";
import { createTRPCClient, TRPCClientError, type TRPCLink } from "@trpc/client";
import { observable } from "@trpc/server/observable";
import * as React from "react";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToString } from "react-dom/server";
import {
	onServerBack,
	startingLink,
	tellServerBack,
	useForgetOnceStarted,
} from "../../lib/starting";
import { StartingGate } from "./StartingGate";
import {
	OpenDeskStart,
	type OpenStart,
	StartingScreen,
} from "./StartingScreen";

type Deps = readonly unknown[] | undefined;
const same = (a: Deps, b: Deps) =>
	!!a && !!b && a.length === b.length && a.every((x, i) => Object.is(x, b[i]));

const internals = (
	React as unknown as {
		__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: {
			H: unknown;
		};
	}
).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;

interface Effect {
	deps: Deps;
	run?: (() => unknown) | undefined;
	cleanup?: unknown;
}

/** The component's hooks, run as React runs them: render, then changed effects. */
function mount<P>(component: (props: P) => ReactNode, props: P) {
	const slots: unknown[] = [];
	let at = 0;
	let dirty = true;
	let tree: ReactNode = null;
	const slot = <T,>(make: () => T): T => {
		const i = at++;
		if (i >= slots.length) slots[i] = make();
		return slots[i] as T;
	};
	const dispatcher = {
		useState(initial: unknown) {
			const s = slot(() => {
				const state = {
					value: initial,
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
		useEffect(run: () => unknown, deps: Deps) {
			const e = slot<Effect>(() => ({ deps: undefined }));
			if (!same(e.deps, deps)) {
				e.deps = deps;
				e.run = run;
			}
		},
	};
	const flush = () => {
		for (let pass = 0; dirty; pass++) {
			if (pass > 20) throw new Error("the component never settles");
			dirty = false;
			at = 0;
			const before = internals.H;
			internals.H = dispatcher;
			try {
				tree = component(props);
			} finally {
				internals.H = before;
			}
			for (const e of slots as Effect[]) {
				if (!e || typeof e !== "object" || !e.run) continue;
				const run = e.run;
				e.run = undefined;
				if (typeof e.cleanup === "function") e.cleanup();
				e.cleanup = run();
			}
		}
		return tree;
	};
	return {
		flush,
		unmount() {
			for (const e of slots as Effect[])
				if (e && typeof e.cleanup === "function") e.cleanup();
		},
	};
}

const desk = <textarea defaultValue="" />;

/** What the gate drew: the desk where it is mounted, what it tells it, and the screen where there is one. */
function drawn(tree: ReactNode) {
	const found = {
		desk: false,
		inert: false,
		screen: null as ReactElement<{
			view: StartingView | null;
			gone?: boolean;
		}> | null,
		told: null as OpenStart | null,
	};
	const walk = (node: ReactNode) => {
		if (Array.isArray(node)) return node.forEach(walk);
		if (!isValidElement(node)) return;
		if (node === desk) found.desk = true;
		if (node.type === StartingScreen) found.screen = node as never;
		const props = node.props as {
			children?: ReactNode;
			inert?: boolean;
			value?: OpenStart | null;
		};
		if (node.type === OpenDeskStart) found.told = props.value ?? null;
		if (props.inert) found.inert = true;
		walk(props.children);
	};
	walk(tree);
	return found;
}
const said = (g: ReturnType<typeof drawn>) =>
	g.screen ? renderToString(g.screen) : "";

const view: StartingView = {
	stage: "checking",
	seconds: 3,
	projects: [
		{ name: "a", state: "checking", opening: false, seconds: 3, notice: null },
	],
};

type Answer = "starting" | "started" | "down" | "silent";

const real = {
	fetch: globalThis.fetch,
	window: (globalThis as { window?: unknown }).window,
	document: (globalThis as { document?: unknown }).document,
};
let unmount = () => {};
afterEach(() => {
	unmount();
	unmount = () => {};
	globalThis.fetch = real.fetch;
	Object.assign(globalThis, { window: real.window, document: real.document });
});

/** The keyboard of a page: who has it, and how often anything moved it. */
function keyboard() {
	const body = {};
	const doc = {
		body,
		activeElement: body as object,
		title: "the desk\u2019s own",
		addEventListener: () => {},
		removeEventListener: () => {},
	};
	const asked = { focus: 0, blur: 0 };
	/** In a tab that is not in front, an element is not given the keyboard. */
	const tab = { front: true };
	const input = {
		isConnected: true,
		disabled: false,
		focus: () => {
			asked.focus++;
			if (tab.front) doc.activeElement = input;
		},
		blur: () => {
			asked.blur++;
			doc.activeElement = body;
		},
	};
	return { doc, body, input, asked, tab };
}

/** The page around the gate. `now` is what the server answers, until changed. */
function page(initial: boolean) {
	const seen = { reloads: 0, refreshes: 0, asks: 0, dials: 0 };
	const server = { now: "starting" as Answer };
	const keys = keyboard();
	const { body, doc, input } = keys;
	Object.assign(globalThis, {
		window: { location: { reload: () => void seen.reloads++ } },
		document: doc,
	});
	const stopHearing = onServerBack(() => void seen.dials++);
	globalThis.fetch = (async () => {
		seen.asks++;
		if (server.now === "down") throw new TypeError("Failed to fetch");
		if (server.now === "silent") return new Promise<never>(() => {});
		return Response.json({
			starting: server.now === "starting" ? view : null,
		});
	}) as unknown as typeof fetch;
	const gate = mount(StartingGate, {
		initial,
		refresh: () => void seen.refreshes++,
		timing: { everyMs: 1, timeoutMs: 5 },
		children: desk,
	});
	unmount = () => {
		stopHearing();
		gate.unmount();
	};
	const now = () => drawn(gate.flush());
	const until = async (
		what: string,
		test: (g: ReturnType<typeof drawn>) => boolean,
	) => {
		for (let i = 0; i < 400; i++) {
			if (test(now())) return now();
			await Bun.sleep(2);
		}
		throw new Error(`never: ${what}`);
	};
	return { seen, server, doc, input, body, keys, now, until };
}

/** Some call of the desk's is answered "still starting". */
async function aCallIsRefused() {
	const end: TRPCLink<AppRouter> = () => () =>
		observable((observer) => {
			observer.error(
				TRPCClientError.from({
					error: {
						message: "m",
						code: -32603,
						data: { code: "SERVICE_UNAVAILABLE" },
					},
				}) as never,
			);
		});
	await createTRPCClient<AppRouter>({ links: [startingLink, end] })
		.system.projects.query()
		.catch(() => {});
}

describe("a page served while starting", () => {
	test("mounts no desk, and loads itself afresh once the server has started", async () => {
		const p = page(true);
		const first = p.now();
		expect(first.desk).toBe(false);
		await p.until("the list", (g) => g.screen?.props.view != null);
		expect(p.seen.reloads).toBe(0);
		p.server.now = "started";
		await p.until("the reload", () => p.seen.reloads > 0);
		expect(p.now().desk).toBe(false);
		await Bun.sleep(20);
		expect(p.seen.reloads).toBe(1);
	});

	test("says it cannot reach a server that is gone, and comes back with it", async () => {
		const p = page(true);
		await p.until("the list", (g) => g.screen?.props.view != null);
		p.server.now = "down";
		const lost = await p.until("lost", (g) => g.screen?.props.gone === true);
		expect(said(lost)).toContain("I can’t reach mfw");
		p.server.now = "starting";
		await p.until("back", (g) => g.screen?.props.gone === false);
		p.server.now = "started";
		await p.until("the reload", () => p.seen.reloads === 1);
	});

	test("names the tab for what it says", async () => {
		const p = page(true);
		await p.until("the list", (g) => g.screen?.props.view != null);
		expect(p.doc.title).toBe("Still starting · mfw");
		p.server.now = "down";
		await p.until("lost", (g) => g.screen?.props.gone === true);
		expect(p.doc.title).toBe("Can’t reach mfw");
		p.server.now = "starting";
		await p.until("back", (g) => g.screen?.props.gone === false);
		expect(p.doc.title).toBe("Still starting · mfw");
	});

	test("a server that accepts and never answers is as good as gone", async () => {
		const p = page(true);
		await p.until("the list", (g) => g.screen?.props.view != null);
		p.server.now = "silent";
		await p.until("lost", (g) => g.screen?.props.gone === true);
	});
});

describe("a desk that was open", () => {
	const nothingLaidOverIt = { desk: true, inert: false, screen: null };

	/** An open desk, the keyboard in its box, told of a start after a refused call. */
	async function told(answer: Answer = "starting") {
		const p = page(false);
		expect(p.now()).toMatchObject({ ...nothingLaidOverIt, told: null });
		expect(p.seen.asks).toBe(0);
		p.input.focus();
		p.keys.asked.focus = 0;
		p.server.now = answer;
		await aCallIsRefused();
		const g = await p.until("told", (g) => g.told !== null);
		return { p, g };
	}
	const started = async (p: ReturnType<typeof page>) => {
		p.server.now = "started";
		const g = await p.until("over", (g) => g.told === null);
		// Long enough for anything put off until later to have run.
		await Bun.sleep(30);
		p.now();
		return g;
	};

	test("is told where the start stands, with nothing laid over it", async () => {
		const { p, g } = await told();
		expect(g).toMatchObject({
			...nothingLaidOverIt,
			told: { view, gone: false },
		});
		expect(p.doc.title).toBe("the desk’s own");
		expect(await started(p)).toMatchObject(nothingLaidOverIt);
		expect(p.seen.refreshes).toBe(1);
		expect(p.seen.reloads).toBe(0);
	});

	test("is told the server is gone, and then that it is back", async () => {
		const { p } = await told();
		p.server.now = "down";
		const lost = await p.until("lost", (g) => g.told?.gone === true);
		expect(lost).toMatchObject(nothingLaidOverIt);
		p.server.now = "starting";
		await p.until("back", (g) => g.told?.gone === false);
		await started(p);
		expect(p.seen.refreshes).toBe(1);
	});

	test("a server that goes before its first answer is said too", async () => {
		const { p, g } = await told("down");
		expect(g).toMatchObject({ ...nothingLaidOverIt, told: { gone: true } });
		await started(p);
		expect(p.seen.refreshes).toBe(1);
	});

	test("never moves the keyboard: where it is stays where it is", async () => {
		const { p } = await told();
		await started(p);
		expect(p.doc.activeElement).toBe(p.input);
		expect(p.keys.asked).toEqual({ focus: 0, blur: 0 });
	});

	test("never moves it for a tab left in the background, then or at a later restart", async () => {
		const { p } = await told();
		p.keys.tab.front = false;
		await started(p);
		// Back on the tab, they let go of the box and read.
		p.keys.tab.front = true;
		p.doc.activeElement = p.body;
		p.server.now = "starting";
		await aCallIsRefused();
		await p.until("told again", (g) => g.told !== null);
		await started(p);
		expect(p.doc.activeElement).toBe(p.body);
		expect(p.keys.asked).toEqual({ focus: 0, blur: 0 });
	});

	test("a refused call that finds the start already over: it is read again, and nothing is said", async () => {
		const p = page(false);
		p.now();
		p.server.now = "started";
		await aCallIsRefused();
		await p.until("asked", () => p.seen.asks > 0);
		await Bun.sleep(20);
		expect(p.now()).toMatchObject({ ...nothingLaidOverIt, told: null });
		// Whatever was refused is asked for again, and told that it may let go of it.
		expect(p.seen.refreshes).toBe(1);
		expect(p.seen.dials).toBe(1);
		expect(p.seen.asks).toBe(1);
	});
});

describe("when the start is over", () => {
	test("the desk is told to dial the server again, and not before", async () => {
		const p = page(false);
		p.now();
		p.server.now = "starting";
		await aCallIsRefused();
		await p.until("told", (g) => g.told !== null);
		expect(p.seen.dials).toBe(0);
		p.server.now = "started";
		await p.until("over", (g) => g.told === null);
		expect(p.seen.dials).toBe(1);
	});

	test("a lost server is forgotten: the next start is not called lost before it is asked", async () => {
		const p = page(false);
		p.now();
		p.server.now = "down";
		await aCallIsRefused();
		await p.until("lost", (g) => g.told?.gone === true);
		p.server.now = "started";
		await p.until("over", (g) => g.told === null);
		p.server.now = "silent";
		await aCallIsRefused();
		// Asked once and not yet given up: nothing is known, so nothing is said.
		expect(p.now().told).toBeNull();
	});
});

describe("what was refused because mfw was starting", () => {
	/** A box or a dialog holding a refusal: how often it was told to let go. */
	function holding(failed: unknown) {
		const seen = { forgot: 0 };
		const held = mount(
			function Holds(props: { failed: unknown }) {
				useForgetOnceStarted(props.failed, () => void seen.forgot++);
				return null;
			},
			{ failed },
		);
		held.flush();
		unmount = held.unmount;
		return { seen, held };
	}

	test("is let go once mfw has started, and not before", () => {
		for (const refusal of [
			PLAIN.stillStarting,
			{ data: { code: "SERVICE_UNAVAILABLE" } },
		]) {
			const { seen, held } = holding(refusal);
			expect(seen.forgot).toBe(0);
			tellServerBack();
			expect(seen.forgot).toBe(1);
			held.unmount();
		}
		unmount = () => {};
	});

	test("anything else stays", () => {
		for (const other of [null, "other", { data: { code: "BAD_REQUEST" } }]) {
			const { seen, held } = holding(other);
			tellServerBack();
			expect(seen.forgot).toBe(0);
			held.unmount();
		}
		unmount = () => {};
	});

	test("nothing listens for a box that has gone", () => {
		const { seen, held } = holding(PLAIN.stillStarting);
		held.unmount();
		unmount = () => {};
		tellServerBack();
		expect(seen.forgot).toBe(0);
	});
});
