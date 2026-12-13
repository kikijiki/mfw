import { describe, expect, test } from "bun:test";
import { BOARD_TEMPLATES } from "@mfw/daemon/board-templates";
import { steerClockScript } from "../../../../tools/screenshots/browser.ts";
import { sheetHtml } from "../../../../tools/screenshots/contactSheet.ts";
import {
	buildManifest,
	DEFAULT_OUT,
	deskPartOf,
	fileName,
	fullPageBands,
	MAX_BAND_DEVICE_PX,
	parseAgo,
	parseArgs,
	partFileName,
	placeholdersOf,
	resolvePath,
	SECTIONS,
	type SeedPlan,
	selectSections,
	shuffled,
	sizesFor,
	TEMPLATE_STATUSES,
	UsageError,
	validateSections,
	validateSeedPlan,
	yesterdayAt,
} from "../../../../tools/screenshots/plan.ts";
import { SEED_PLAN } from "../../../../tools/screenshots/seedPlan.ts";
import { stateDiff } from "../../../../tools/screenshots/stateDiff.ts";
import { checkTabStops } from "../../../../tools/screenshots/tabStops.ts";

describe("screenshots: CLI", () => {
	test("defaults: one light 1440x900 pass at 2x", () => {
		const o = parseArgs([]);
		expect(o.sizes).toEqual([{ w: 1440, h: 900 }]);
		expect(o.scale).toBe(2);
		expect(o.themes).toEqual(["light"]);
		expect(o.only).toEqual([]);
		expect(o.dryRun).toBe(false);
		// no --out: the script writes into the repo's tracked docs/screenshots
		expect(o.out).toBeNull();
		expect(DEFAULT_OUT).toBe("docs/screenshots");
	});

	test("every flag, in both `--k v` and `--k=v` forms", () => {
		const o = parseArgs([
			"--sizes",
			"1920x1080,390x844",
			"--scale=1",
			"--theme",
			"both",
			"--only",
			"home, board",
			"--out=/tmp/x",
			"--publish-dir",
			"/tmp/site",
			"--dry-run",
		]);
		expect(o.sizes.map((s) => `${s.w}x${s.h}`)).toEqual([
			"1920x1080",
			"390x844",
		]);
		expect(o.scale).toBe(1);
		expect(o.themes).toEqual(["dark", "light"]);
		expect(o.only).toEqual(["home", "board"]);
		expect(o.out).toBe("/tmp/x");
		expect(o.publishDir).toBe("/tmp/site");
		expect(o.dryRun).toBe(true);
	});

	test("bad input is a usage error", () => {
		expect(() => parseArgs(["--nope"])).toThrow(UsageError);
		expect(() => parseArgs(["--theme", "sepia"])).toThrow(UsageError);
		expect(() => parseArgs(["--sizes", "big"])).toThrow(UsageError);
		expect(() => parseArgs(["--scale", "9"])).toThrow(UsageError);
		expect(() => parseArgs(["--only"])).toThrow(UsageError);
		expect(() => parseArgs(["stray"])).toThrow(UsageError);
	});

	test("--only picks sections and names the unknown ones", () => {
		expect(selectSections(["home"]).map((s) => s.name)).toEqual(["home"]);
		expect(() => selectSections(["home", "nope"])).toThrow(/nope/);
	});

	test("phone sections keep their own size; the rest follow --sizes", () => {
		const requested = [{ w: 1920, h: 1080 }];
		const phone = SECTIONS.find((s) => s.name === "phone-home");
		const board = SECTIONS.find((s) => s.name === "board");
		expect(sizesFor(phone as never, requested)).toEqual([{ w: 390, h: 844 }]);
		expect(sizesFor(board as never, requested)).toEqual(requested);
	});
});

describe("screenshots: names and manifest", () => {
	test("file names are deterministic", () => {
		expect(fileName("board", "dark", { w: 1440, h: 900 })).toBe(
			"board-dark-1440x900.png",
		);
	});

	test("the manifest is sorted and keeps skips", () => {
		const entry = (name: string, theme: "dark" | "light") => ({
			name,
			title: name,
			path: `${name}-${theme}-1440x900.png`,
			file: `${name}-${theme}-1440x900.png`,
			viewport: { w: 1440, h: 900 },
			scale: 2,
			theme,
			route: `/${name}`,
		});
		const m = buildManifest({
			generatedAt: "2026-10-12T00:00:00.000Z",
			commit: "abc1234",
			scale: 2,
			themes: ["dark", "light"],
			screenshots: [
				entry("home", "light"),
				entry("board", "dark"),
				entry("home", "dark"),
			],
			skipped: [
				{ name: "repo", title: "Repo", reason: "not available in this build" },
				{ name: "docs", title: "Docs", reason: "not available in this build" },
			],
		});
		expect(m.screenshots.map((e) => e.file)).toEqual([
			"board-dark-1440x900.png",
			"home-dark-1440x900.png",
			"home-light-1440x900.png",
		]);
		expect(m.skipped.map((s) => s.name)).toEqual(["docs", "repo"]);
		expect(m.commit).toBe("abc1234");
	});
});

describe("screenshots: seed plan", () => {
	test("the shipped plan and section list are valid", () => {
		expect(validateSeedPlan(SEED_PLAN)).toEqual([]);
		expect(validateSections(SECTIONS, SEED_PLAN)).toEqual([]);
	});

	test("the template statuses match the daemon's templates", () => {
		for (const t of BOARD_TEMPLATES) {
			if (t.id in TEMPLATE_STATUSES) {
				expect(
					TEMPLATE_STATUSES[t.id as keyof typeof TEMPLATE_STATUSES],
				).toEqual(t.statuses);
			}
		}
	});

	test("the plan covers every status, a parent with children, dependencies and live runs", () => {
		const harbor = SEED_PLAN.projects.find((p) => p.key === "harbor");
		expect(harbor).toBeDefined();
		const statuses = new Set(harbor?.tasks.map((t) => t.status));
		for (const s of TEMPLATE_STATUSES["mfw-default"])
			expect(statuses.has(s)).toBe(true);
		expect(
			harbor?.tasks.filter((t) => t.parent === "limits").length,
		).toBeGreaterThan(2);
		expect(harbor?.tasks.some((t) => (t.dependsOn ?? []).length > 0)).toBe(
			true,
		);
		expect(
			harbor?.runs.some(
				(r) => r.end === "live" && r.activity === "needs_answer",
			),
		).toBe(true);
		expect(harbor?.groups?.length).toBe(1);
		expect(SEED_PLAN.projects.map((p) => p.template).sort()).toEqual([
			"kanban",
			"mfw-default",
			"planning",
		]);
	});

	test("the validator names what is wrong", () => {
		const bad: SeedPlan = {
			usage: { subscriptions: [] },
			projects: [
				{
					key: "p",
					name: "p",
					template: "kanban",
					repo: "x",
					tasks: [
						{ alias: "a", title: "A", status: "ready", created: "1d" },
						{
							alias: "b",
							title: "B",
							status: "todo",
							parent: "c",
							created: "bogus",
						},
					],
					runs: [
						{
							alias: "r",
							task: "ghost",
							harness: "claude-cli",
							model: "m",
							start: "1h",
							minutes: 1,
							end: "live",
							costUsd: 0,
							tokensIn: 0,
							tokensOut: 0,
						},
					],
				},
			],
		};
		const problems = validateSeedPlan(bad).join("\n");
		expect(problems).toMatch(/'ready' is not in kanban/);
		expect(problems).toMatch(/unknown reference 'c'/);
		expect(problems).toMatch(/bad age 'bogus'/);
		expect(problems).toMatch(/unknown task 'ghost'/);
		expect(problems).toMatch(/needs an activity/);
	});

	test("ages parse and reject nonsense", () => {
		expect(parseAgo("90m")).toBe(90);
		expect(parseAgo("2h30m")).toBe(150);
		expect(parseAgo("1d2h")).toBe(1560);
		expect(() => parseAgo("soon")).toThrow();
	});

	test("section paths resolve against seeded ids", () => {
		const ids = {
			projects: { harbor: "harbor-api" },
			tasks: { harbor: { admin: "HARBORAPI-5" } },
			runs: { headersRun: "01RUN" },
			groups: {},
		};
		expect(placeholdersOf("/p/{p:harbor}/n/task:{t:harbor:admin}")).toEqual([
			["p", "harbor", undefined],
			["t", "harbor", "admin"],
		]);
		expect(resolvePath("/p/{p:harbor}/flow?node=run:{r:headersRun}", ids)).toBe(
			"/p/harbor-api/flow?node=run:01RUN",
		);
		expect(() => resolvePath("/p/{p:nope}", ids)).toThrow(/unresolved/);
	});
});

describe("the seeded owner cursor", () => {
	test("yesterdayAt is yesterday evening UTC from the seed instant, across a month edge", () => {
		const seedNow = Date.UTC(2026, 11, 1, 6, 30);
		expect(new Date(yesterdayAt(seedNow, 18, 40)).toISOString()).toBe(
			"2026-11-30T18:40:00.000Z",
		);
	});
});

describe("the contact sheet", () => {
	test("each row puts ours beside the prototype's, captioned, and escapes its words", () => {
		const html = sheetHtml({
			title: "Desk <1>",
			imageWidth: 700,
			sourceWidth: 1440,
			rows: [
				{
					label: "Home",
					ours: "/img/0.png",
					proto: "/img/1.png",
					crop: { y: 1440, h: 720 },
					note: 'a "quote"',
				},
			],
		});
		expect(html).toContain("Desk &lt;1&gt;");
		expect(html).toContain("mfw (built app)");
		expect(html).toContain("prototype");
		// A 720px band of a 1440px-wide image shown at 700px is 350px high, starting 700px down.
		expect(html).toContain("height:350px");
		expect(html).toContain("margin-top:-700px");
		expect(html).toContain("&quot;quote&quot;");
	});
});

describe("screenshots: whole-page capture", () => {
	test("a page that fits is one band; a taller one is cut with no gap and no overlap", () => {
		expect(fullPageBands(900, 2)).toEqual([[0, 900]]);
		const bands = fullPageBands(21_345, 2);
		expect(bands.length).toBe(3);
		let at = 0;
		for (const [top, h] of bands) {
			expect(top).toBe(at);
			expect(h * 2).toBeLessThanOrEqual(MAX_BAND_DEVICE_PX);
			at += h;
		}
		expect(at).toBe(21_345);
	});
	test("a part is named -pN, a single one keeps its name", () => {
		expect(partFileName("a-dark-1440x900.png", 1, 1)).toBe(
			"a-dark-1440x900.png",
		);
		expect(partFileName("a-dark-1440x900.png", 2, 3)).toBe(
			"a-dark-1440x900-p2.png",
		);
	});
	test("the catalog is always a whole page; --full-page asks for it everywhere", () => {
		const cat = SECTIONS.find((s) => s.name === "lead-catalog");
		expect(cat?.fullPage).toBe(true);
		expect(parseArgs(["--full-page"]).fullPage).toBe(true);
		expect(parseArgs([]).fullPage).toBe(false);
	});
});

describe("screenshots: the offline section is deterministic", () => {
	test("every section whose action moves the page clock has a steered clock, in all three lists", async () => {
		// Loaded by a path the app's typecheck does not follow: these two reach into the database package, which the app does not depend on.
		const tool = (file: string) =>
			import(`../../../../tools/screenshots/${file}.ts`) as Promise<
				Record<string, typeof SECTIONS>
			>;
		const desk = (await tool("seedDesk")).DESK_SECTIONS ?? [];
		const chat = (await tool("seedChat")).CHAT_SECTIONS ?? [];
		const movers = [...SECTIONS, ...desk, ...chat].filter(
			(s) => s.action === "offline" || s.action === "chatOffline",
		);
		expect(movers.map((s) => s.name).sort()).toEqual([
			"chat-offline",
			"lead-offline",
			"note-offline",
		]);
		for (const s of movers) {
			expect(s.steeredClock).toBe(true);
			expect(s.realClock).toBeUndefined();
		}
	});
	test("the desk's sections are three lists in the whole-tool check, each section in exactly one", async () => {
		const tool = (file: string) =>
			import(`../../../../tools/screenshots/${file}.ts`) as Promise<
				Record<string, unknown>
			>;
		const desk = await tool("seedDesk");
		const all = desk.DESK_SECTIONS as typeof SECTIONS;
		const plan = all.filter((s) => deskPartOf(s.name) === "plan");
		const screens = all.filter((s) => deskPartOf(s.name) === "screens");
		const peeks = all.filter((s) => deskPartOf(s.name) === "peeks");
		expect(plan.length + screens.length + peeks.length).toBe(all.length);
		// the long sweeps on their own: with them in either half, that half took ten minutes
		expect(peeks.map((s) => s.name)).toEqual(
			all.map((s) => s.name).filter((n) => n.startsWith("plan-peek-clamp")),
		);
		expect(peeks.length).toBe(6);
		expect(plan.length).toBeGreaterThan(15);
		expect(screens.length).toBeGreaterThan(15);
		const ci = await Bun.file(
			`${import.meta.dir}/../../../../tools/screenshots-ci.ts`,
		).text();
		for (const name of ["plan", "screens", "peeks"])
			expect(ci).toContain(
				`"desk-${name}": { MFW_SHOTS_DESK: "1", MFW_SHOTS_DESK_PART: "${name}" }`,
			);
		expect(ci).not.toMatch(/\bdesk: \{/);
	});
	test("--shuffle: the same seed gives the same order, with every section once", () => {
		const names = SECTIONS.map((s) => s.name);
		const a = shuffled(names, 7);
		expect(shuffled(names, 7)).toEqual(a);
		expect(a).not.toEqual(names);
		expect(shuffled(names, 8)).not.toEqual(a);
		expect([...a].sort()).toEqual([...names].sort());
		expect(parseArgs([]).shuffle).toBeNull();
		expect(parseArgs(["--shuffle", "7"]).shuffle).toBe(7);
		expect(() => parseArgs(["--shuffle", "soon"])).toThrow();
	});
	test("the steered clock runs and jumps on request", () => {
		const win: Record<string, unknown> = {};
		new Function("window", steerClockScript())(win);
		const D = win.Date as DateConstructor;
		const before = D.now();
		(win.__shotsAdvance as (ms: number) => number)(31_000);
		expect(D.now() - before).toBeGreaterThanOrEqual(31_000);
		expect(D.now() - before).toBeLessThan(33_000);
		expect(new D(0).getTime()).toBe(0);
	});
});

describe("screenshots: 'the daemon's state did not change'", () => {
	const inbox = (age: number, items: string[]) => ({
		inbox: { items, budget: { debt: { oldestAgeMs: age, count: 2 } } },
	});
	test("an age read off the wall clock is not a change; everything else is, by path", () => {
		expect(stateDiff(inbox(1000, ["a"]), inbox(1202, ["a"]))).toEqual([]);
		expect(stateDiff(inbox(1000, ["a"]), inbox(1202, ["a", "b"]))).toEqual([
			'$.inbox.items.1: undefined -> "b"',
		]);
		// an age that appears or goes is a change
		expect(
			stateDiff({ oldestAgeMs: 5, x: 1 }, { oldestAgeMs: null, x: 1 }),
		).toHaveLength(1);
		expect(
			stateDiff({ a: { count: 2, ageMs: 1 } }, { a: { count: 3, ageMs: 1 } }),
		).toEqual(["$.a.count: 2 -> 3"]);
	});
});

describe("screenshots: the Tab-stop check", () => {
	const claim = (text: string, over = {}) => ({
		inLine: true,
		tag: "span",
		text,
		claim: "host-observed" as string | null,
		label: false,
		...over,
	});
	test("one stop per claim phrase that opens something passes", () => {
		const r = checkTabStops(
			[
				claim("Two agents are at work"),
				claim("It’s a calm one", { claim: "inference" }),
			],
			{ declared: 2, claims: 3, labels: 1 },
		);
		expect(r.problems).toEqual([]);
	});
	test("punctuation, a label, a clinging edge and a count mismatch are caught", () => {
		const bad = checkTabStops(
			[
				claim(". "),
				claim("Delivery worker", { label: true, claim: null }),
				claim(" Landed overnight"),
			],
			{ declared: 2, claims: 4, labels: 1 },
		);
		expect(bad.problems.length).toBe(5);
		expect(bad.problems.join("\n")).toContain("declares 2");
		expect(bad.problems.join("\n")).toContain("punctuation only");
		expect(bad.problems.join("\n")).toContain("a label is a Tab stop");
		expect(bad.problems.join("\n")).toContain("clinging");
	});
	test("a quote opened inside a phrase may close it", () => {
		const r = checkTabStops([claim("Landed overnight: “Webhooks”")], {
			declared: 1,
			claims: 1,
			labels: 1,
		});
		expect(r.problems).toEqual([]);
	});
	test("the five tab sections exist and name a stop-counting action", () => {
		const names = SECTIONS.filter((s) => s.name.startsWith("tabs-"));
		expect(names.map((s) => s.name)).toEqual([
			"tabs-home",
			"tabs-calm",
			"tabs-decision",
			"tabs-failed",
			"tabs-paused",
		]);
		for (const s of names) expect(s.action).toMatch(/TabStops$|^tabStops$/);
	});
});

describe("screenshots: contact sheet crops both sides", () => {
	test("a proto crop band is shifted and clipped like ours", () => {
		const html = sheetHtml({
			title: "t",
			imageWidth: 500,
			sourceWidth: 1000,
			rows: [
				{
					label: "a",
					ours: "/o.png",
					proto: "/p.png",
					crop: { y: 100, h: 400 },
					protoCrop: { y: 200, h: 300 },
				},
			],
		});
		expect(html).toContain("margin-top:-100px");
		expect(html).toContain("margin-top:-50px");
		expect(html).toContain("height:150px;overflow:hidden");
	});
});
