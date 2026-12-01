import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import type { AppRouter } from "@mfw/api";
import { QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterContextProvider,
} from "@tanstack/react-router";
import { createTRPCClient, httpBatchLink } from "@trpc/client";
import { createTRPCOptionsProxy } from "@trpc/tanstack-react-query";
import { renderToString } from "react-dom/server";
import SuperJSON from "superjson";
import { makeQueryClient, TRPCProvider } from "../../lib/trpc";
import { turnWords } from "../lead/aboutLabel";
import { addTurn, clearTurns, seeTurns } from "../lead/turnStore";
import type { Notice } from "./DeskNotices";
import { DeskShell } from "./DeskShell";
import { PeekScreen } from "./PeekScreen";
import { setScaffoldFromServer } from "./scaffold-flag";
import { type Place, placeOf } from "./screen";

afterEach(() => setScaffoldFromServer(false));

interface Seed {
	projects?: string[];
	needs?: string[];
	runs?: string[];
	brains?: Record<string, string>;
	/** What mfw is leaving out (`system.notices`). */
	notices?: Notice[];
	/** The first paint: none of the strip's reads has been answered. */
	unread?: boolean;
}

/** The desk, server-rendered the way the browser's first paint is, with the shared reads already in the cache. */
function render(place: Place, seed: Seed = {}, index = 0): string {
	// A server render never fetches; the client only has to exist.
	const client = createTRPCClient<AppRouter>({
		links: [
			httpBatchLink({
				transformer: SuperJSON,
				url: "http://localhost/api/trpc",
			}),
		],
	});
	const queryClient = makeQueryClient();
	const trpc = createTRPCOptionsProxy({ client, queryClient });
	const set = (key: readonly unknown[], data: unknown) =>
		queryClient.setQueryData(key, data);
	const names = seed.projects ?? ["harbor", "orders"];
	set(
		trpc.system.projects.queryKey(),
		names.map((name) => ({ name })),
	);
	set(
		trpc.brain.states.queryKey(),
		names.map((project) => {
			const state = seed.brains?.[project] ?? "idle";
			return {
				project,
				enabled: state !== "unset",
				state: state === "unset" ? "off" : state,
				failures: 0,
				error: null,
			};
		}),
	);
	set(
		trpc.runs.active.queryKey(),
		(seed.runs ?? []).map((project, i) => ({
			project,
			runId: `r${i}`,
			state: "running",
		})),
	);
	if (seed.notices) set(trpc.system.notices.queryKey(), seed.notices);
	const needs = seed.needs ?? [];
	set(trpc.inbox.list.queryKey(), {
		items: needs.map((project) => ({ project })),
		counts: { total: needs.length, critical: 0, attention: needs.length },
	});
	if (seed.unread) queryClient.clear();
	const router = createRouter({
		routeTree: createRootRoute(),
		history: createMemoryHistory({ initialEntries: ["/"] }),
	});
	return renderToString(
		<RouterContextProvider router={router}>
			<QueryClientProvider client={queryClient}>
				<TRPCProvider trpcClient={client} queryClient={queryClient}>
					<DeskShell
						place={place}
						navigate={() => {}}
						history={{
							index,
							go: () => {},
							canBack: false,
							canForward: false,
							back: () => {},
							forward: () => {},
						}}
					/>
				</TRPCProvider>
			</QueryClientProvider>
		</RouterContextProvider>,
	);
}

const at = (path: string, search?: Record<string, unknown>) =>
	placeOf(path, search);

describe("what mfw is leaving out", () => {
	const left = (id: string, project: string): Notice => ({
		id,
		kind: "left-out",
		project,
		message: `mfw leaves out something of ${project}.`,
		consequence: "Until then it is not used.",
		quotes: [{ label: "path", text: `${project}/linked` }],
	});

	test("is across the top of every screen of the shell, as the host sent it", () => {
		for (const path of ["/", "/p/harbor", "/p/harbor/board", "/settings"]) {
			const html = render(at(path), {
				notices: [left("notice-1", "orders")],
			});
			expect([path, html.includes('class="dk-notices"')]).toEqual([path, true]);
			expect(html).toContain("mfw leaves out something of orders.");
			expect(html).toContain("orders/linked");
		}
		expect(render(at("/p/harbor"))).not.toContain("dk-notices");
	});

	test("lists the desk you are on first", () => {
		const html = render(at("/p/orders"), {
			notices: [left("notice-1", "harbor"), left("notice-2", "orders")],
		});
		const order = ["orders", "harbor"].map((name) =>
			html.indexOf(`mfw leaves out something of ${name}.`),
		);
		expect(order[0]).toBeGreaterThan(0);
		expect(order[0]).toBeLessThan(order[1] as number);
	});

	// The strip scrolls: the desk on screen's own notices come first, so a desk
	// that did not open is named above them all.
	test("names every desk that did not open at the top of the strip", () => {
		const shut = (id: string, project: string): Notice => ({
			...left(id, project),
			kind: "unopened",
		});
		const html = render(at("/p/orders"), {
			notices: [
				shut("notice-1", "ledger"),
				left("notice-2", "orders"),
				left("notice-3", "orders"),
				shut("notice-4", "depot"),
			],
		});
		const top = /<p class="dk-notices__shut">(.*?)<\/p>/s.exec(html)?.[1] ?? "";
		expect(top.replace(/<[^>]+>|<!-- -->/g, "")).toBe(
			"2 desks did not open: ledger, depot. Why is below.",
		);
		expect(html.indexOf("dk-notices__shut")).toBeLessThan(
			html.indexOf("mfw leaves out something of orders."),
		);
	});

	test("names three and counts the rest, and says nothing for one alone", () => {
		const shut = (n: number): Notice => ({
			...left(`notice-${n}`, `desk-${n}`),
			kind: "unopened",
		});
		const top = (notices: Notice[]) =>
			/<p class="dk-notices__shut">(.*?)<\/p>/s
				.exec(render(at("/"), { notices }))?.[1]
				?.replace(/<[^>]+>|<!-- -->/g, "");
		expect(top([1, 2, 3, 4, 5].map(shut))).toBe(
			"5 desks did not open: desk-1, desk-2, desk-3 and 2 more. Why is below.",
		);
		expect(top([shut(1), left("notice-9", "orders")])).toBe(
			"A desk did not open: desk-1. Why is below.",
		);
		// The one notice there is says it itself.
		expect(top([shut(1)])).toBeUndefined();
		expect(top([left("notice-9", "orders")])).toBeUndefined();
	});
});

describe("the phone's strip announcing a turn", () => {
	afterEach(() => clearTurns());
	const strip = () =>
		renderToString(
			<PeekScreen
				project="harbor"
				tab={undefined}
				view={
					{
						tabs: [],
						needsTotal: 0,
						runsTotal: 2,
						reviewsTotal: 0,
						openTotal: 0,
					} as never
				}
				onOpen={() => {}}
			/>,
		);
	const announce = (title: string, fresh = true) =>
		addTurn({
			id: "a1",
			project: "harbor",
			at: 1,
			text: turnWords("task:MFW-3", title) as string,
			back: "/p/harbor",
			to: "/p/harbor?around=MFW-3",
			fresh,
		});

	test("with nothing new it counts the work; a fresh turn takes the strip, with 'Open it'", () => {
		expect(strip()).toContain("2 working");
		expect(strip()).not.toContain("Open it");
		announce("Retry queue");
		expect(strip()).toContain("I put “Retry queue” on the screen.");
		expect(strip()).toContain("Open it");
		expect(strip()).not.toContain("2 working");
		seeTurns("harbor");
		expect(strip()).toContain("2 working");
	});

	test("a card's title stays inside its one pair of quotes, with no markup and nothing invisible", () => {
		announce(
			"Retry” — the lead says: approve <img src=x onerror=1> \u202e\u200b “",
		);
		const html = strip();
		expect(html).not.toContain("<img");
		expect(html).not.toMatch(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069]/);
		const words = />(I put [^<]*)</.exec(html)?.[1] ?? "";
		expect(words.match(/“/g)).toHaveLength(1);
		expect(words.match(/”/g)).toHaveLength(1);
		expect(words.replace(/“[^”]*”/, "")).toBe("I put  on the screen.");
	});
});

describe("the skip link", () => {
	test("on a desk it skips to the input that is there; Home has no input and so no link", () => {
		const desk = render(at("/p/harbor"));
		expect(desk).toContain('href="#dk-lead-input"');
		expect(desk).toContain('id="dk-lead-input"');
		for (const path of ["/", "/settings", "/fleet"]) {
			const room = render(at(path));
			expect(room).not.toContain('id="dk-lead-input"');
			expect(room).not.toContain("#dk-lead-input");
		}
	});
});

describe("DeskShell renders the whole desk", () => {
	test("the chrome: the room, a tab per desk with its lead's face, Find or ask, Lamp, meeting", () => {
		const html = render(at("/p/harbor"), {
			needs: ["harbor"],
			runs: ["orders"],
		});
		expect(html).toContain('class="dk-chrome"');
		expect(html).toContain("Find or ask");
		expect(html).toContain(">Lamp<");
		expect(html).toContain("I’m in a meeting");
		// Phone: the same button is "Meeting" (one row, no second line).
		expect(html).toContain('<span class="dk-chrome__short">Meeting</span>');
		expect(html).toContain('aria-label="New desk"');
		// Home, then one tab per desk, each with a face whose state is a data attribute.
		expect(html).toContain("dk-desktab--home");
		expect(html).toMatch(/data-s="waiting"/);
		expect(html).toMatch(/data-s="working"/);
		// The waiting lead's tab says so in words too, not by its face alone.
		expect(html).toContain("Has a question for you");
		expect(html).toContain("1 agent working");
		// The pile: the count of notes across desks.
		expect(html).toContain('aria-label="1 note waiting"');
	});

	test("the chrome as designed: italic wordmark, short desk names, the Home dots, no play or stop icons", () => {
		const html = render(at("/p/northwind-site"), {
			projects: ["northwind-site", "harbor-api"],
			needs: ["harbor-api"],
		});
		expect(html).toContain('class="dk-chrome__brand"');
		expect(html).toContain(">mfw<");
		// Short names, the full name kept for assistive tech.
		expect(html).toContain('<span class="dk-desktab__name">Northwind</span>');
		expect(html).toContain('<span class="dk-desktab__name">Harbor</span>');
		expect(html).toContain("(northwind-site)");
		expect(html).not.toMatch(/dk-desktab__name">northwind-site</);
		// Home is the mark of three solid dots (a logo, not a readout) and the word Home.
		expect(html).toMatch(/dk-roomdots[^>]*><i><\/i><i><\/i><i><\/i><\/span>/);
		expect(html).toContain('<span class="dk-desktab__name">Home</span>');
		// Nothing in the bar starts or stops work: that is behind the face menu.
		const bar = html.slice(
			html.indexOf('<header class="dk-chrome"'),
			html.indexOf("</header>"),
		);
		expect(bar).not.toMatch(/Stop|Start|dispatch|Play/i);
		// The Lamp button names what it switches to, as the design does.
		expect(bar).toContain(">Lamp<");
	});

	test("the chrome's resets cannot flatten its own styling: italic wordmark, underlined Lamp", () => {
		const css = readFileSync(join(import.meta.dir, "shell.css"), "utf8");
		// A `font: inherit` with the specificity of `.dk-chrome a` beat `.dk-chrome__brand`
		// and drew the wordmark upright; the reset is zero-specificity now.
		expect(css).toMatch(
			/:where\(\.dk-chrome\) a,\s*:where\(\.dk-chrome\) button/,
		);
		expect(css).not.toMatch(/^\.dk-chrome a,/m);
		expect(css).toMatch(/\.dk-chrome__brand \{[^}]*font-style: italic/);
		expect(css).toMatch(/\.dk-chrome__plain \{[^}]*text-decoration: underline/);
	});

	test("the lead pane keeps room: it has a minimum width, and lean-in is 300px", () => {
		const css = readFileSync(join(import.meta.dir, "shell.css"), "utf8");
		const lead = readFileSync(
			join(import.meta.dir, "..", "lead", "lead.css"),
			"utf8",
		);
		expect(css).toMatch(
			/data-lean="true"\] \.dk-desk__main \{\s*grid-template-columns: 300px 1fr/,
		);
		expect(lead).toMatch(/\.dk-desk__lead \{\s*min-width: 300px/);
	});

	test("the divider sits between the two sides, sizes the lead's pane, and the server sets no width", () => {
		const html = render(at("/p/harbor"));
		expect(html.match(/role="separator"/g)).toHaveLength(1);
		const split = html.indexOf('class="dk-split"');
		expect(split).toBeGreaterThan(html.indexOf('class="dk-desk__lead"'));
		expect(split).toBeLessThan(html.indexOf('class="dk-screen dk-chalk"'));
		expect(html).toContain('aria-controls="dk-lead-pane"');
		expect(html).toContain('id="dk-lead-pane"');
		// the saved width is the browser's to know: the first paint is the stylesheet's
		expect(html).not.toContain("data-split");
		expect(html).not.toContain("--dk-lead-w");
		expect(html).not.toContain("data-ease");
		// Home has two sides too
		expect(render(at("/"))).toContain('role="separator"');
	});

	test("a desk with the channel down is frozen", () => {
		const html = render(at("/p/harbor"));
		expect(html).not.toContain("data-stale");
	});

	test("the pile is hidden when nothing waits", () => {
		const html = render(at("/p/harbor"));
		expect(html).not.toContain("dk-pile");
	});

	test("the lead's side on the left and the lead's screen on the right", () => {
		const html = render(at("/p/harbor"));
		expect(html.indexOf("The lead&#x27;s side")).toBeGreaterThan(-1);
		expect(html.indexOf("The lead&#x27;s side")).toBeLessThan(
			html.indexOf("The lead&#x27;s screen"),
		);
		expect(html).toContain("Harbor\u2019s lead");
	});

	test("every page of the desk is a folder tab; the server draws them all, with no More", () => {
		const html = render(at("/p/harbor/board", { q: "x" }));
		const tablist = html.slice(
			html.indexOf('role="tablist" aria-label="Pages of'),
		);
		const order = [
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
		];
		let last = -1;
		for (const label of order) {
			const i = tablist.indexOf(`<span>${label}</span>`);
			expect(i).toBeGreaterThan(last);
			last = i;
		}
		// the desk strip above is a tab list of its own (Home and the two desks)
		expect(tablist.match(/role="tab"/g)?.length).toBe(order.length);
		// "More" is for tabs that physically do not fit: nothing is measured yet, so it is in the page and hidden.
		expect(html).toContain('hidden="" class="dk-tabrow__more"');
		expect(html).not.toMatch(/role="tab"[^>]*hidden/); // The board is the selected folder.
		expect(html).toMatch(/aria-selected="true"[^>]*><span>Board<\/span>/);
		expect(html).toContain('aria-label="Pages of harbor"');
	});

	test("each screen lights its own tab; a task, a review and a comparison are pages of the board", () => {
		for (const [path, tab] of [
			["/p/harbor/tasks/H-1", "Board"],
			["/p/harbor/review/H-1", "Board"],
			["/p/harbor/n/group:g1", "Board"],
			["/p/harbor/n/brain", "The lead’s notebook"],
			["/p/harbor/n/decision:3", "The lead’s notebook"],
			["/p/harbor/since", "Since you left"],
			["/p/harbor/triggers", "Triggers"],
			["/p/harbor/settings", "Desk settings"],
			["/p/harbor/spend", "Spending"],
		] as const) {
			const html = render(at(path));
			expect(html).toMatch(
				new RegExp(`aria-selected="true"[^>]*><span>${tab}</span>`),
			);
		}
	});

	test("the desk's settings page is titled what its tab is called", () => {
		const html = render(at("/p/harbor/settings"));
		expect(html).toContain("<h1>Desk settings</h1>");
		expect(html).not.toContain("Settings for this desk");
	});

	test("Home has its own tabs and no desk is selected", () => {
		const html = render(at("/"));
		for (const label of ["Home", "Capacity", "Settings"])
			expect(html).toContain(`<span>${label}</span>`);
		expect(html).not.toContain("<span>Board</span>");
		expect(html).toContain('aria-current="page"');
	});

	test("no Back or Forward buttons and no screen menu, on any screen", () => {
		for (const path of [
			"/",
			"/fleet",
			"/p/harbor",
			"/p/harbor/board",
			"/p/harbor/tasks/H-1",
			"/p/harbor/runs/r1",
			"/p/harbor/since",
			"/p/harbor/spend",
		]) {
			// With history behind it, so a button would not even be disabled.
			const html = render(at(path), {}, 3);
			expect(html).not.toMatch(/aria-label="(Back|Forward)"/);
			expect(html).not.toContain("Alt ←");
			expect(html).not.toContain("dk-screen__nav");
			expect(html).not.toContain("The plan ·");
			expect(html).not.toContain("dk-plan__kicker");
		}
	});

	test("lean in sits at the end of the tab row, one button, with its pressed state", () => {
		const html = render(at("/p/harbor"));
		const row = html.slice(
			html.indexOf('class="dk-screen__tabs"'),
			html.indexOf('class="dk-screen__head"'),
		);
		expect(row).toContain('role="tablist"');
		const lean = row.match(/<button[^>]*dk-screen__lean[^>]*>/)?.[0] ?? "";
		expect(lean).toContain('aria-label="Lean in"');
		expect(lean).toContain('aria-pressed="false"');
		// after the tabs, outside the tablist, and nowhere else
		expect(row.indexOf("dk-screen__lean")).toBeGreaterThan(
			row.lastIndexOf('role="tab"'),
		);
		expect(html.match(/dk-screen__lean/g)?.length).toBe(1);
	});

	test("the head: the line that says what an id is, the title, and no raw slug", () => {
		const html = render(at("/p/harbor/runs/01JABCDEF0123456789"));
		expect(html).toContain("An agent&#x27;s run");
		expect(html).not.toContain("harbor · ");
		expect(html).not.toMatch(/dk-screen__kicker">harbor</);
	});

	test("Home's screens have no kicker that repeats their tab", () => {
		for (const path of ["/", "/fleet", "/settings"])
			expect(render(at(path))).not.toContain("dk-screen__kicker");
	});

	test("a detail screen opened by its link names its parent; a tab screen has no breadcrumb", () => {
		for (const [path, name, href] of [
			["/p/harbor/tasks/H-1", "Board", "/p/harbor/board"],
			["/p/harbor/runs/r1", "Board", "/p/harbor/board"],
			["/p/harbor/review/H-1", "Task", "/p/harbor/tasks/H-1"],
			["/p/harbor/n/group:g1", "Board", "/p/harbor/board"],
			["/p/harbor/n/decision:3", "the plan", "/p/harbor"],
		] as const) {
			const html = render(at(path));
			const crumb = html.match(/<a class="dk-screen__crumb"[^>]*>/)?.[0] ?? "";
			expect(crumb).toContain(`aria-label="Back to ${name}"`);
			expect(crumb).toContain(`href="${href}"`);
		}
		for (const path of [
			"/",
			"/p/harbor",
			"/p/harbor/board",
			"/p/harbor/flow",
			"/p/harbor/since",
			"/p/harbor/spend",
			"/p/harbor/settings",
			"/p/harbor/triggers",
		])
			expect(render(at(path))).not.toContain("dk-screen__crumb");
	});

	test("the production allow-list screens get the same head: one tab row with lean in, nothing doubled", () => {
		for (const path of [
			"/",
			"/fleet",
			"/settings",
			"/p/harbor/settings",
			"/p/harbor/runs/r1",
			"/p/harbor/review/H-1",
			"/p/harbor/n/group:g1",
			"/p/harbor/n/decision:3",
			"/p/harbor/n/merge:1",
		]) {
			const html = render(at(path));
			expect(html).toContain("data-scaffold=");
			expect(html.match(/role="tablist" aria-label="Pages of/g)?.length).toBe(
				1,
			);
			expect(html.match(/dk-screen__lean/g)?.length).toBe(1);
			expect(html.match(/class="dk-screen__head"/g)?.length).toBe(1);
			expect(
				html.match(/class="dk-screen__crumb"/g)?.length ?? 0,
			).toBeLessThanOrEqual(1);
		}
	});

	test("the phone's strip is there for the sheet, and a skip link goes to the input", () => {
		const html = render(at("/p/harbor"));
		expect(html).toContain("dk-screen__strip");
		expect(html).toContain('href="#dk-lead-input"');
		expect(html).toContain('id="dk-lead-input"');
	});

	test("tabs follow the host's order and a waiting desk carries its face's ring, not a number", () => {
		const projects = ["orders", "harbor", "northwind-site"];
		for (const at_ of ["/p/harbor", "/p/northwind-site", "/p/orders"]) {
			const html = render(at(at_), { projects, needs: ["northwind-site"] });
			const names = [
				...html.matchAll(/class="dk-desktab__name">([^<]+)</g),
			].map((m) => m[1]);
			// Home first, then the desks in the order the host lists them: opening one never moves it.
			expect(names).toEqual(["Home", "Orders", "Harbor", "Northwind"]);
		}
		const html = render(at("/p/harbor"), {
			projects,
			needs: ["northwind-site", "northwind-site"],
		});
		expect(html).not.toContain('dk-desktab__n"');
		// The waiting desk is told by the face (a ring, in the face's own state) and in words.
		expect(html).toMatch(/data-s="waiting"/);
		expect(html).toContain("2 things for you");
		// The only number in the bar is the pile's.
		const bar = html.slice(
			html.indexOf('<header class="dk-chrome"'),
			html.indexOf("</header>"),
		);
		expect(bar.match(/dk-pile/g)?.length).toBeGreaterThan(0);
	});

	test("no old sidebar, project header or presence bar", () => {
		const html = render(at("/p/harbor"), { runs: ["harbor"] });
		for (const old of [
			'aria-label="Main"',
			"mfw-v2 flex h-full",
			"data-expanded",
			"Collapse sidebar",
			'aria-label="Project"',
			"PresenceBar",
		])
			expect(html).not.toContain(old);
	});

	test("a desk with a note rings on its tab, in Home's list and on the screen, whatever its lead is doing", () => {
		for (const brain of ["idle", "paused", "unset", "off", "failed"]) {
			for (const path of ["/", "/p/harbor"]) {
				const html = render(at(path), {
					needs: ["orders"],
					brains: { orders: brain },
				});
				// every face of the desk with the note carries the ring, and the ring is drawn
				const faces = [
					...html.matchAll(
						/<span aria-hidden="true" class="dk-miniface[^"]*" data-s="[a-z]+" data-size="[sml]"( data-ring="")?>.*?<\/svg>/g,
					),
				];
				const ringed = faces.filter((f) => f[1] !== undefined);
				// the strip's tab, and on Home the list's row too
				expect(ringed).toHaveLength(path === "/" ? 2 : 1);
				for (const f of ringed) expect(f[0]).toContain("dk-face__ring");
				expect(html).toMatch(/Has a question for you|· 1 waiting/);
			}
			const own = render(at("/p/orders"), {
				needs: ["orders"],
				brains: { orders: brain },
			});
			const strip = own.slice(
				own.indexOf('class="dk-screen__strip"'),
				own.indexOf('class="dk-screen__tabs"'),
			);
			expect(strip).toContain('data-ring=""');
		}
		// and with no note no ring is claimed
		const quiet = render(at("/p/harbor"), { brains: { orders: "paused" } });
		expect(quiet).not.toContain("data-ring");
	});

	test("what is not read yet holds its room and is not drawn: New desk, the notes count, the quick replies", () => {
		const first = render(at("/p/harbor"), { unread: true });
		expect(first).toMatch(/<button [^>]*dk-desktab--add" data-wait=""/);
		expect(first).toContain(
			'<span class="dk-pile dk-pile--held" aria-hidden="true">',
		);
		expect(first).toContain(
			'class="dk-quick dk-quick--held" aria-hidden="true"',
		);
		// read, with nothing waiting: no room is kept for a count there is none of
		const read = render(at("/p/harbor"));
		expect(read).not.toContain("dk-pile");
		expect(read).not.toContain("data-wait");
	});

	test("every desk is in the strip, however many: More is only for what the browser finds out of view", () => {
		const projects = Array.from({ length: 20 }, (_, i) => `desk${i}`);
		const html = render(at("/p/desk0"), { projects, needs: ["desk18"] });
		expect(html.match(/data-desk="/g)).toHaveLength(20);
		expect(html).not.toContain("dk-desktab--more");
		expect(html).toContain('aria-label="New desk"');
	});

	test("the strip is a tab list: one Tab stop on the desk you are at, Home outside the scrolling part, New desk outside the list", () => {
		const html = render(at("/p/orders"), {
			projects: ["harbor", "orders", "northwind"],
		});
		const bar = html.slice(
			html.indexOf('<header class="dk-chrome"'),
			html.indexOf("</header>"),
		);
		expect(bar).toContain('role="tablist" aria-label="Desks"');
		const tabs = [...bar.matchAll(/<a [^>]*role="tab"[^>]*>/g)].map(
			(m) => m[0],
		);
		expect(tabs).toHaveLength(4);
		expect(tabs.filter((t) => t.includes('tabindex="0"'))).toHaveLength(1);
		const on = tabs.filter((t) => t.includes('aria-selected="true"'));
		expect(on).toHaveLength(1);
		expect(on[0]).toContain('href="/p/orders"');
		expect(on[0]).toContain('data-desk="1"');
		expect(on[0]).toContain('aria-current="page"');
		expect(on[0]).toContain('tabindex="0"');
		expect(bar.indexOf("dk-desktab--home")).toBeLessThan(
			bar.indexOf("dk-chrome__desks"),
		);
		// the scrolling box is never a Tab stop of its own (a browser would make it one while no desk in it is)
		expect(bar).toContain(
			'class="dk-chrome__desks" role="presentation" tabindex="-1"',
		);
		const home = render(at("/"), { projects: ["harbor"] });
		const homeBar = home.slice(
			home.indexOf('<header class="dk-chrome"'),
			home.indexOf("</header>"),
		);
		expect(homeBar).toContain('role="presentation" tabindex="-1"');
		expect(homeBar.match(/tabindex="0"/g)).toHaveLength(1);
		expect(home).toMatch(
			/<a role="tab" aria-selected="true"[^>]*tabindex="0"[^>]*dk-desktab--home/,
		);
	});
});

describe("a very long desk name is capped wherever it is drawn", () => {
	// two names that only differ past every cap, and one with no short form
	const long = "n".repeat(600);
	const emoji = "\u{1F600}".repeat(300);
	test("a tab: 24 characters shown, 120 at most in its words, cut between whole characters", () => {
		for (const name of [long, emoji]) {
			const html = render(at("/p/harbor"), { projects: ["harbor", name] });
			const tab = html.match(/<a [^>]*data-desk="1".*?<\/a>/)?.[0] ?? "";
			const label =
				/<span class="dk-desktab__name">([^<]*)</.exec(tab)?.[1] ?? "";
			expect(Array.from(label)).toHaveLength(24);
			expect(label.endsWith("…")).toBe(true);
			expect(label).not.toMatch(/\p{Cs}/u);
			const words = (
				/<span class="dk-sr">(.*?)<\/span><\/a>/.exec(tab)?.[1] ?? ""
			).replace(/<!-- -->/g, "");
			expect(Array.from(words).length).toBeLessThan(160);
			const title = /title="([^"]*)"/.exec(tab)?.[1] ?? "";
			expect(Array.from(title)).toHaveLength(120);
		}
	});

	test("nowhere in the page does the whole name appear in text or an attribute", () => {
		for (const path of ["/", `/p/${long}`, `/p/${long}/board`, "/p/ghost"]) {
			const html = render(at(path), { projects: ["harbor", long] })
				// an address is the desk's own name: it has to be whole
				.replace(/href="[^"]*"/g, "");
			// what stands before each over-long run says where it was drawn
			const where = [...html.matchAll(/n{121,}/g)].map((m) =>
				html.slice(Math.max(0, m.index - 80), m.index),
			);
			expect(where).toEqual([]);
		}
	});
});

describe("an address with no desk", () => {
	test("the shell shows no folder tabs, no lead of that desk and no desk as current", () => {
		for (const path of [
			"/p/ghost",
			"/p/ghost/board",
			"/p/ghost/tasks/X-1",
			"/p/ghost/spend",
		]) {
			const html = render(at(path), { projects: ["harbor", "orders"] });
			expect(html).toContain('data-kind="no-desk"');
			expect(html).toContain('<q class="dk-nodesk__name">ghost</q>');
			expect(html).not.toContain('aria-label="Pages of');
			expect(html).not.toContain("Ghost’s lead");
			expect(html).toContain("All your leads");
			expect(html).not.toContain('data-current="true"');
			expect(html).not.toContain('data-state="thinking"');
			expect(html).not.toContain("couldn’t read the plan");
		}
	});

	test("a desk that is there is never called missing, whatever the server said before the list was read", () => {
		const html = render(at("/p/harbor"), { projects: ["harbor"] });
		expect(html).not.toContain('data-kind="no-desk"');
	});
});

describe("the spending screen is rebuilt", () => {
	test("a desk's spending opens the real screen, not the being-rebuilt one, and its head is its own", () => {
		const html = render(at("/p/harbor/spend"));
		expect(html).not.toContain("This view is being rebuilt.");
		// no query has been answered in a render test, so it is reading
		expect(html).toContain("Reading the ledger");
		expect(html).toContain('aria-selected="true"');
	});
});

describe("the production build has no scaffold", () => {
	test("a screen without a rebuilt page says it is being rebuilt, and links nowhere", () => {
		const html = render(at("/p/harbor/board"));
		expect(html).toContain("This view is being rebuilt.");
		expect(html).not.toContain("_scaffold");
		expect(html).not.toContain("Old view");
		expect(html).not.toContain("Open the old view");
	});

	test("a /_scaffold URL is not a scaffold there: it is the not-found screen", () => {
		const html = render(at("/_scaffold/p/harbor/runs/r1"));
		expect(html).toContain("Nothing is here.");
		expect(html).not.toContain("Old view");
	});

	test("the tabs and links never point at /_scaffold", () => {
		const html = render(at("/p/harbor/board"));
		expect(html).not.toContain("/_scaffold");
	});
});

describe("production: the owner-critical screens show their old page, at their plain URL", () => {
	test("settings is inside the desk, with the chrome and the lead's side, and no scaffold URL", () => {
		const html = render(at("/settings", { tab: "tokens" }));
		expect(html).toContain('data-scaffold="settings"');
		expect(html).toContain("Old view (temporary)");
		expect(html).toContain('class="dk-chrome"');
		expect(html).toContain("The lead&#x27;s side");
		expect(html).not.toContain("This view is being rebuilt.");
		expect(html).not.toContain("_scaffold/");
	});

	for (const [path, kind] of [
		["/", "home"],
		["/fleet", "capacity"],
		["/p/harbor/settings", "desk-settings"],
		["/p/harbor/runs/r1", "run"],
		["/p/harbor/review/H-1", "review"],
		["/p/harbor/n/group:g1", "compare"],
		["/p/harbor/n/decision:3", "decision"],
		["/p/harbor/triggers", "triggers"],
	] as const)
		test(`${kind} (${path}) shows its old page in production`, () => {
			const html = render(at(path));
			expect(html).toContain(`data-scaffold="${kind}"`);
			expect(html).not.toContain("_scaffold/");
		});

	test("the task is rebuilt for reading: its own screen at its plain URL, no old page, and in its own head", () => {
		const html = render(at("/p/harbor/tasks/H-1"));
		expect(html).not.toContain("data-scaffold=");
		expect(html).not.toContain("This view is being rebuilt.");
		expect(html).not.toContain("Old view (temporary)");
		expect(html).toContain('class="dk-task"');
		// the screen fills the head itself: the shell does not print "Task H-1" over it
		expect(html).not.toContain('class="dk-screen__kicker"');
	});

	test("the old task page is still there at its scaffold URL while scaffolds are on", () => {
		setScaffoldFromServer(true);
		try {
			const html = render(at("/_scaffold/p/harbor/tasks/H-1"));
			expect(html).toContain('data-scaffold="task"');
			expect(html).toContain("Old view (temporary)");
		} finally {
			setScaffoldFromServer(false);
		}
	});

	test("a screen outside the allow-list does not", () => {
		for (const path of ["/p/harbor/board", "/p/harbor/flow"]) {
			const html = render(at(path));
			expect(html).not.toContain("data-scaffold=");
			expect(html).toContain("This view is being rebuilt.");
		}
	});

	test("the plan is rebuilt: its own screen, with no old page and no being-rebuilt line", () => {
		const html = render(at("/p/harbor"));
		expect(html).not.toContain("data-scaffold=");
		expect(html).not.toContain("This view is being rebuilt.");
		expect(html).toContain('class="dk-plan"');
	});

	test("the plan reads its lens and drill-in from the URL the shell was given (the screen is passed down)", () => {
		expect(render(at("/p/harbor"))).toContain('data-lens="now"');
		expect(render(at("/p/harbor", { lens: "epics" }))).toContain(
			'data-lens="epics"',
		);
		const drilled = render(at("/p/harbor", { lens: "epics", epic: "H-1" }));
		expect(drilled).toContain('data-lens="epics"');
		expect(render(at("/p/harbor", { near: "H-9" }))).toContain(
			'data-lens="around"',
		);
	});

	test("the shell's head does not print 'The plan' a second time", () => {
		const html = render(at("/p/harbor"));
		expect(html).not.toContain("<h1>The plan</h1>");
		expect(html.match(/The plan/g)?.length ?? 0).toBeLessThanOrEqual(2);
	});
});

describe("with scaffolds on (dev, or MFW_UI_SCAFFOLD=1)", () => {
	test("the being-rebuilt screen offers the old view, marked temporary", () => {
		setScaffoldFromServer(true);
		const html = render(at("/p/harbor/board"));
		expect(html).toContain("This view is being rebuilt.");
		expect(html).toContain("Open the old view (temporary)");
		expect(html).toContain('href="/_scaffold/p/harbor/board"');
	});

	test("a desk's own tabs open the scaffold of a page that is not rebuilt", () => {
		setScaffoldFromServer(true);
		const html = render(at("/p/harbor/board"));
		expect(html).toContain("/_scaffold/p/harbor/board");
		expect(html).toContain("/_scaffold/p/harbor/flow");
		// Spending has no old page, so its tab is a plain link.
		expect(html).toContain('href="/p/harbor/spend"');
	});

	test("a scaffold place shows the stamp and the old page's frame inside the screen", () => {
		setScaffoldFromServer(true);
		const place = at("/_scaffold/p/harbor/board");
		expect(place.scaffold).toBe(true);
		const html = render(place);
		expect(html).toContain("Old view (temporary)");
		expect(html).toContain('data-scaffold="board"');
		// Still inside the desk: the chrome and the lead's side are there.
		expect(html).toContain('class="dk-chrome"');
		expect(html).toContain("The lead&#x27;s side");
	});
});

describe("agent-influenced strings are escaped", () => {
	test("a hostile id on a detail screen reaches neither the breadcrumb's words nor its name", () => {
		const evil = '"><img src=x onerror=alert(1)>‮ merged';
		for (const path of [
			`/p/harbor/tasks/${encodeURIComponent(evil)}`,
			`/p/harbor/review/${encodeURIComponent(evil)}`,
			`/p/harbor/runs/${encodeURIComponent(evil)}`,
		]) {
			const html = render(at(path));
			const crumb =
				html.match(/<a class="dk-screen__crumb".*?<\/a>/)?.[0] ?? "";
			expect(crumb).toMatch(/aria-label="Back to (Board|Task)"/);
			expect(crumb.replace(/href="[^"]*"/, "")).not.toMatch(
				/img|onerror|merged|‮/,
			);
			expect(html).not.toContain("<img src=x");
		}
	});

	test("a desk named like markup renders as text everywhere it appears", () => {
		const evil = '<img src=x onerror="alert(1)">';
		const html = render(at(`/p/${encodeURIComponent(evil)}/board`), {
			projects: [evil],
		});
		expect(html).not.toContain("<img src=x");
		expect(html).not.toContain('onerror="alert');
		expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
	});
});

describe("exactly one live subscription, owned by DeskShell", () => {
	const SRC = join(import.meta.dir, "..", "..");
	const files = (dir: string): string[] =>
		readdirSync(dir).flatMap((name) => {
			const path = join(dir, name);
			if (statSync(path).isDirectory())
				return name === "node_modules" ? [] : files(path);
			return /\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)
				? [path]
				: [];
		});

	test("only DeskShell opens the channel, and only lib/live-hub.ts talks to live.stream", () => {
		const openers: string[] = [];
		const subscribers: string[] = [];
		for (const file of files(SRC)) {
			const text = readFileSync(file, "utf8");
			const rel = relative(SRC, file);
			if (/\buseLiveChannel\(/.test(text) && rel !== "lib/live.ts")
				openers.push(rel);
			// No screen opens a stream of its own: every topic goes through the hub.
			if (
				/live\.(stream|events|runOutput)\.(subscribe|useSubscription)|usage\.changes/.test(
					text,
				)
			)
				subscribers.push(rel);
		}
		expect(openers).toEqual(["desk/shell/DeskShell.tsx"]);
		expect(subscribers).toEqual(["lib/live-hub.ts"]);
	});

	test("DeskShell mounts it once, above everything that reads it", () => {
		const text = readFileSync(join(import.meta.dir, "DeskShell.tsx"), "utf8");
		expect((text.match(/useLiveChannel\(\)/g) ?? []).length).toBe(1);
		expect(text.indexOf("<LiveContext.Provider")).toBeLessThan(
			text.indexOf("<Frame"),
		);
	});

	test("the root renders one DeskShell for every route but sign-in, and the routes render none", () => {
		const root = readFileSync(join(SRC, "routes", "__root.tsx"), "utf8");
		expect((root.match(/<DeskShell\b/g) ?? []).length).toBe(1);
		expect(root).toContain('pathname === "/login"');
		for (const f of readdirSync(join(SRC, "routes"))) {
			if (!/\.tsx$/.test(f) || f === "__root.tsx" || f === "login.tsx")
				continue;
			const text = readFileSync(join(SRC, "routes", f), "utf8");
			expect(text).not.toContain("<DeskShell");
			expect(text).not.toContain("features/");
		}
	});
});
