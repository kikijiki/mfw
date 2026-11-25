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
import { DeskShell } from "./DeskShell";
import { setScaffoldFromServer } from "./scaffold-flag";
import { type Place, placeOf } from "./screen";

afterEach(() => setScaffoldFromServer(false));

interface Seed {
	projects?: string[];
	needs?: string[];
	runs?: string[];
	brains?: Record<string, string>;
}

/** The desk, server-rendered the way the browser's first paint is, with the shared reads already in the cache. */
function render(place: Place, seed: Seed = {}): string {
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
		names.map((project) => ({
			project,
			enabled: true,
			state: seed.brains?.[project] ?? "idle",
			failures: 0,
			error: null,
		})),
	);
	set(
		trpc.runs.active.queryKey(),
		(seed.runs ?? []).map((project, i) => ({ project, runId: `r${i}` })),
	);
	const needs = seed.needs ?? [];
	set(trpc.inbox.list.queryKey(), {
		items: needs.map((project) => ({ project })),
		counts: { total: needs.length, critical: 0, attention: needs.length },
	});
	set(trpc.inbox.headlines.queryKey(), []);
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

describe("DeskShell renders the whole desk", () => {
	test("the chrome: the room, a tab per desk with its lead's face, Find or ask, Lamp, meeting", () => {
		const html = render(at("/p/harbor"), {
			needs: ["harbor"],
			runs: ["orders"],
		});
		expect(html).toContain('class="dk-chrome"');
		expect(html).toContain("Find or ask");
		expect(html).toContain(">Lamp<");
		expect(html).toContain("I&#x27;m in a meeting");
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
		expect(html).toMatch(/harbor(<!-- -->)?&#x27;s lead/);
	});

	test("always-visible folder tabs: Plan, Board, Timeline, Docs, Repo, Spending, More", () => {
		const html = render(at("/p/harbor/board", { q: "x" }));
		const tablist = html.slice(html.indexOf('role="tablist"'));
		const order = [
			"Plan",
			"Board",
			"Timeline",
			"Docs",
			"Repo",
			"Spending",
			"More",
		];
		let last = -1;
		for (const label of order) {
			const i = tablist.indexOf(`<span>${label}</span>`);
			expect(i).toBeGreaterThan(last);
			last = i;
		}
		// The board is the selected folder.
		expect(html).toMatch(/aria-selected="true"[^>]*><span>Board<\/span>/);
		expect(html).toContain('aria-label="Pages of harbor"');
	});

	test("a task, a review and a comparison are pages of the board; the lead's notebook is under More", () => {
		for (const [path, tab] of [
			["/p/harbor/tasks/H-1", "Board"],
			["/p/harbor/review/H-1", "Board"],
			["/p/harbor/n/group:g1", "Board"],
			["/p/harbor/n/brain", "More"],
			["/p/harbor/since", "More"],
			["/p/harbor/spend", "Spending"],
		] as const) {
			const html = render(at(path));
			expect(html).toMatch(
				new RegExp(`aria-selected="true"[^>]*><span>${tab}</span>`),
			);
		}
	});

	test("Home has its own tabs and no desk is selected", () => {
		const html = render(at("/"));
		for (const label of ["Home", "Capacity", "Settings"])
			expect(html).toContain(`<span>${label}</span>`);
		expect(html).not.toContain("<span>Board</span>");
		expect(html).toContain('aria-current="page"');
	});

	test("the screen head: back and forward, the kicker and title, lean in", () => {
		const html = render(at("/p/harbor/runs/01JABCDEF0123456789"));
		expect(html).toContain('aria-label="Back"');
		expect(html).toContain('aria-label="Forward"');
		expect(html).toContain("harbor · an agent&#x27;s run");
		expect(html).toContain('aria-label="Lean in"');
		// No history yet: both arrows are real disabled buttons.
		expect(html).toMatch(/aria-label="Back"[^>]*disabled/);
	});

	test("the phone's strip is there for the sheet, and a skip link goes to the input", () => {
		const html = render(at("/p/harbor"));
		expect(html).toContain("dk-screen__strip");
		expect(html).toContain('href="#dk-lead-input"');
		expect(html).toContain('id="dk-lead-input"');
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

	test("more desks than fit fold into 'N more', still showing faces", () => {
		const projects = Array.from({ length: 9 }, (_, i) => `desk${i}`);
		const html = render(at("/p/desk0"), { projects, needs: ["desk8"] });
		expect(html).toContain("dk-desktab--more");
		expect(html).toMatch(/3(<!-- -->)? more/);
		// The one that needs you is inline, not folded away.
		expect(html).toContain("desk8");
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
		["/p/harbor/tasks/H-1", "task"],
		["/p/harbor/runs/r1", "run"],
		["/p/harbor/review/H-1", "review"],
		["/p/harbor/n/group:g1", "compare"],
		["/p/harbor/n/decision:3", "decision"],
	] as const)
		test(`${kind} (${path}) shows its old page in production`, () => {
			const html = render(at(path));
			expect(html).toContain(`data-scaffold="${kind}"`);
			expect(html).not.toContain("_scaffold/");
		});

	test("a screen outside the allow-list does not", () => {
		for (const path of ["/p/harbor", "/p/harbor/board", "/p/harbor/flow"]) {
			const html = render(at(path));
			expect(html).not.toContain("data-scaffold=");
			expect(html).toContain("This view is being rebuilt.");
		}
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

	test("only DeskShell opens the channel, and only lib/live.ts talks to live.events", () => {
		const openers: string[] = [];
		const subscribers: string[] = [];
		for (const file of files(SRC)) {
			const text = readFileSync(file, "utf8");
			const rel = relative(SRC, file);
			if (/\buseLiveChannel\(/.test(text) && rel !== "lib/live.ts")
				openers.push(rel);
			if (/live\.events\.subscribe|live\.events\.useSubscription/.test(text))
				subscribers.push(rel);
		}
		expect(openers).toEqual(["desk/shell/DeskShell.tsx"]);
		expect(subscribers).toEqual(["lib/live.ts"]);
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
