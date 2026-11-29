import { afterEach, describe, expect, test } from "bun:test";
import { ROUTES, type RouteName } from "~/routes";
import { setScaffoldFromServer } from "./scaffold-flag";
import {
	hrefOf,
	isCatalogPath,
	placeOf,
	SCAFFOLD_PREFIX,
	SCREEN_KINDS,
	type Screen,
	screenOf,
} from "./screen";

afterEach(() => setScaffoldFromServer(false));

/**
 * One real URL per ROUTES entry. `satisfies Record<RouteName, ...>` makes a new
 * route fail to compile until it has a sample here, so the table cannot lag
 * behind the router.
 */
const SAMPLES = {
	root: { url: "/", screen: "-" },
	index: { url: "/", screen: "home" },
	fleet: { url: "/fleet", screen: "capacity" },
	fleetResources: { url: "/fleet/resources", screen: "capacity" },
	fleetRunpod: { url: "/fleet/runpod", screen: "capacity" },
	fleetOpenrouter: { url: "/fleet/openrouter", screen: "capacity" },
	notFound: { url: "/nowhere/at/all", screen: "not-found" },
	settings: { url: "/settings?tab=tokens", screen: "settings" },
	project: { url: "/p/harbor", screen: "-" },
	projectIndex: { url: "/p/harbor", screen: "plan" },
	board: {
		url: "/p/harbor/board?q=retry&node=task:H-44&tab=changes",
		screen: "board",
	},
	flow: { url: "/p/harbor/flow?w=7d&node=run:r1", screen: "timeline" },
	node: { url: "/p/harbor/n/run:01J0?entry=3", screen: "run" },
	docs: { url: "/p/harbor/docs/adr/MFW-ADR-7?q=wal", screen: "docs" },
	adrs: { url: "/p/harbor/adrs?adr=MFW-ADR-7", screen: "-" },
	spend: { url: "/p/harbor/spend", screen: "spend" },
	since: { url: "/p/harbor/since", screen: "since" },
	task: { url: "/p/harbor/tasks/H-44", screen: "task" },
	reviewTask: { url: "/p/harbor/review/H-44", screen: "review" },
	repo: {
		url: "/p/harbor/repo/branches/feature/x?q=a",
		screen: "repo",
	},
	files: { url: "/p/harbor/files?run=r1", screen: "-" },
	projectSettings: { url: "/p/harbor/settings", screen: "desk-settings" },
	triggers: { url: "/p/harbor/triggers?highlight=d1", screen: "triggers" },
	run: { url: "/p/harbor/runs/01J0?entry=3&q=boom", screen: "run" },
} as const satisfies Record<RouteName, { url: string; screen: string }>;

const split = (url: string): [string, string] => {
	const i = url.indexOf("?");
	return i < 0 ? [url, ""] : [url.slice(0, i), url.slice(i)];
};

describe("screenOf and hrefOf, for every ROUTES entry", () => {
	test("the sample table covers exactly ROUTES", () => {
		expect(Object.keys(SAMPLES).sort()).toEqual(Object.keys(ROUTES).sort());
	});

	for (const name of Object.keys(ROUTES) as RouteName[]) {
		const sample = SAMPLES[name];
		test(`${name}: ${sample.url} is a screen and round-trips`, () => {
			const [path, search] = split(sample.url);
			// A redirect or a layout is not a screen of its own: the router moves on.
			if (ROUTES[name].screen === "-") {
				expect(sample.screen).toBe("-");
				return;
			}
			const place = placeOf(path, search);
			expect(place.screen.kind as string).toBe(sample.screen);
			// The route table names what each path shows (the node route dispatches by ref).
			if (name !== "node")
				expect(place.screen.kind as string).toBe(ROUTES[name].screen);
			if (place.screen.kind === "not-found") return;
			const back = hrefOf(place.screen, place.project);
			const [bp, bs] = split(back);
			expect(placeOf(bp, bs)).toEqual(place);
			// Writing again changes nothing: the URL is canonical.
			expect(hrefOf(placeOf(bp, bs).screen, place.project)).toBe(back);
		});
	}

	test("every ROUTES screen name is a real Screen kind", () => {
		for (const spec of Object.values(ROUTES)) {
			if (spec.screen === "-" || spec.screen.includes(" ")) continue;
			expect(SCREEN_KINDS as readonly string[]).toContain(spec.screen);
		}
	});
});

describe("hrefOf is the inverse of screenOf for each kind of screen", () => {
	const screens: [Screen, string | null][] = [
		[{ kind: "home" }, null],
		[{ kind: "capacity", tab: "overview" }, null],
		[{ kind: "capacity", tab: "runpod" }, null],
		[{ kind: "settings", tab: "tokens" }, null],
		[{ kind: "plan" }, "harbor"],
		[{ kind: "plan", lens: "epics" }, "harbor"],
		[{ kind: "plan", lens: "epics", focus: "H-12" }, "harbor"],
		[{ kind: "plan", lens: "epics", expand: "parked" }, "harbor"],
		[{ kind: "plan", expand: "done" }, "harbor"],
		[{ kind: "plan", around: "H-40" }, "harbor"],
		[{ kind: "board", search: {} }, "harbor"],
		[
			{
				kind: "board",
				search: { q: "x y", gate: "review", node: "task:H-1", tab: "changes" },
			},
			"harbor",
		],
		[{ kind: "timeline", search: { w: "7d", f: "a b" } }, "harbor"],
		[{ kind: "task", id: "H-44" }, "harbor"],
		[{ kind: "task", id: "A/B", tab: "definition" }, "harbor"],
		[{ kind: "run", id: "01J0" }, "harbor"],
		[{ kind: "run", id: "01J0", entry: 0, q: "boom" }, "harbor"],
		[{ kind: "review", taskId: "H-47" }, "harbor"],
		[{ kind: "compare", id: "g1" }, "harbor"],
		[{ kind: "decision", id: 12 }, "harbor"],
		[{ kind: "notebook" }, "harbor"],
		[{ kind: "node", ref: "turn:abc" }, "harbor"],
		[{ kind: "docs", splat: "" }, "harbor"],
		[{ kind: "docs", splat: "docs/guide/set up.md", q: "wal mode" }, "harbor"],
		[{ kind: "repo", splat: "", search: {} }, "harbor"],
		[
			{
				kind: "repo",
				splat: "compare/main...feature/x",
				search: { mode: "two-dot", f: "a.ts" },
			},
			"harbor",
		],
		[{ kind: "triggers" }, "harbor"],
		[{ kind: "triggers", highlight: "d1" }, "harbor"],
		[{ kind: "desk-settings" }, "harbor"],
		[{ kind: "spend" }, "harbor"],
		[{ kind: "since" }, "harbor"],
	];
	for (const [screen, project] of screens) {
		test(`${screen.kind} ${JSON.stringify(screen)}`, () => {
			const url = hrefOf(screen, project);
			expect(url.startsWith("/")).toBe(true);
			expect(url.startsWith("//")).toBe(false);
			const [path, search] = split(url);
			expect(placeOf(path, search)).toEqual({
				project,
				screen,
				scaffold: false,
			});
		});
	}

	test("a project name with a space survives", () => {
		const url = hrefOf({ kind: "plan" }, "my desk");
		expect(url).toBe("/p/my%20desk");
		expect(placeOf(url).project).toBe("my desk");
	});

	test("a desk screen without a desk is a programming error, not a bad URL", () => {
		expect(() => hrefOf({ kind: "board", search: {} })).toThrow();
	});
});

describe("the deep links", () => {
	test("/p/x/runs/<id> is the run screen on desk x", () => {
		expect(placeOf("/p/x/runs/01J0")).toEqual({
			project: "x",
			screen: { kind: "run", id: "01J0" },
			scaffold: false,
		});
	});

	test("/p/x/board?node=task:X is the board with the task selected", () => {
		const place = placeOf("/p/x/board", { node: "task:X" });
		expect(place.project).toBe("x");
		expect(place.screen).toEqual({
			kind: "board",
			search: { node: "task:X" },
		});
	});

	test("an old node link opens the screen of what it names", () => {
		expect(screenOf("/p/x/n/task:H-1").kind).toBe("task");
		expect(screenOf("/p/x/n/run:r1").kind).toBe("run");
		expect(screenOf("/p/x/n/group:g1").kind).toBe("compare");
		expect(screenOf("/p/x/n/decision:7").kind).toBe("decision");
		expect(screenOf("/p/x/n/brain").kind).toBe("notebook");
		expect(screenOf("/p/x/n/sub:r1/c1")).toEqual({ kind: "run", id: "r1" });
		expect(screenOf("/p/x/n/merge:3").kind).toBe("node");
	});

	test("an invalid node ref, a bad escape and an unknown path are not-found", () => {
		expect(screenOf("/p/x/n/nonsense:1").kind).toBe("not-found");
		expect(screenOf("/p/x/n/%E0%A4%A").kind).toBe("not-found");
		expect(screenOf("/p/x/unknown").kind).toBe("not-found");
		expect(screenOf("/fleet/unknown").kind).toBe("not-found");
		expect(screenOf("/p").kind).toBe("not-found");
	});

	test("the router's number coercion does not turn a path into a number", () => {
		expect(screenOf("/p/x/repo/files", { path: 2024, ref: 1234567 })).toEqual({
			kind: "repo",
			splat: "files",
			search: { path: "2024", ref: "1234567" },
		});
	});
});

describe("the scaffold mount", () => {
	test("is an ordinary unknown path while scaffolds are off", () => {
		expect(placeOf(`${SCAFFOLD_PREFIX}/p/x/board`).screen.kind).toBe(
			"not-found",
		);
		expect(placeOf(SCAFFOLD_PREFIX).screen.kind).toBe("not-found");
	});

	test("maps to the same screen, flagged, while scaffolds are on", () => {
		setScaffoldFromServer(true);
		expect(placeOf(`${SCAFFOLD_PREFIX}/p/x/board`, { q: "a" })).toEqual({
			project: "x",
			screen: { kind: "board", search: { q: "a" } },
			scaffold: true,
		});
		expect(placeOf(SCAFFOLD_PREFIX).screen.kind).toBe("home");
		const url = hrefOf({ kind: "run", id: "r1" }, "x", { scaffold: true });
		expect(url).toBe("/_scaffold/p/x/runs/r1");
		expect(placeOf(url).scaffold).toBe(true);
	});
});

describe("the primitives catalog path", () => {
	test("is recognised with or without a mount prefix or trailing slash", () => {
		for (const p of [
			"/_scaffold/catalog",
			"/mfw/_scaffold/catalog",
			"/_scaffold/catalog/",
		])
			expect(isCatalogPath(p)).toBe(true);
		for (const p of ["/", "/p/x", "/_scaffold/p/x/board", "/catalog"])
			expect(isCatalogPath(p)).toBe(false);
	});
	test("is not a screen: placeOf calls it not-found, so a production build 404s it", () => {
		expect(placeOf("/_scaffold/catalog").screen.kind).toBe("not-found");
	});
});

describe("the plan's view is in the URL", () => {
	test("the lens, the epic opened, the card pointed at and an open fold round-trip", () => {
		expect(hrefOf({ kind: "plan" }, "harbor")).toBe("/p/harbor");
		expect(
			hrefOf({ kind: "plan", lens: "epics", focus: "H-12" }, "harbor"),
		).toBe("/p/harbor?lens=epics&epic=H-12");
		expect(
			placeOf("/p/harbor", "lens=epics&epic=H-12&fold=done").screen,
		).toEqual({ kind: "plan", lens: "epics", focus: "H-12", expand: "done" });
	});

	test("an epic alone means the epics lens; a card to look near wins over the rest", () => {
		expect(placeOf("/p/harbor", "epic=H-1").screen).toEqual({
			kind: "plan",
			lens: "epics",
			focus: "H-1",
		});
		expect(placeOf("/p/harbor", "near=H-9&lens=epics&epic=H-1").screen).toEqual(
			{ kind: "plan", around: "H-9" },
		);
	});

	test("?focus= opens the same drill-in as ?epic=", () => {
		expect(placeOf("/p/harbor", "focus=H-3").screen).toEqual(
			placeOf("/p/harbor", "epic=H-3").screen,
		);
	});

	test("nonsense is the plain plan, never an error", () => {
		expect(placeOf("/p/harbor", "lens=sideways&fold=all").screen).toEqual({
			kind: "plan",
		});
	});

	test("two views are two links, so Back moves between them", () => {
		const a = hrefOf({ kind: "plan" }, "harbor");
		const b = hrefOf({ kind: "plan", lens: "epics", focus: "H-1" }, "harbor");
		expect(a).not.toBe(b);
	});
});

describe("a desk's address, however it spaces the name", () => {
	test("is that desk: the server and the browser read it alike", () => {
		for (const spelling of [
			"two words",
			"two words ",
			" two words",
			"two\u00a0words\u00a0",
			"two\twords\t",
			"two    words",
		])
			expect(placeOf(`/p/${encodeURIComponent(spelling)}/board`).project).toBe(
				"two words",
			);
	});
});
