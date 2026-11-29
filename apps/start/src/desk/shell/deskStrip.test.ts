import { describe, expect, test } from "bun:test";
import {
	type DeskTab,
	deskStripView,
	desksOutOfView,
	deskWaits,
	faceLabel,
	faceOf,
	type StripBrain,
	scrollEdges,
	stripOverflows,
	stripReveal,
	tabTitle,
} from "./deskStrip";

const brain = (
	project: string,
	state: StripBrain["state"],
	enabled = true,
): StripBrain => ({ project, enabled, state, failures: 0, error: null });

describe("the face of a desk", () => {
	const idle = brain("a", "idle");
	test("each state of the lead has its own face", () => {
		expect(faceOf({ brain: idle, needs: 0, runs: 0 })).toBe("resting");
		expect(faceOf({ brain: idle, needs: 0, runs: 2 })).toBe("working");
		expect(faceOf({ brain: idle, needs: 1, runs: 2 })).toBe("waiting");
		expect(faceOf({ brain: brain("a", "turn"), needs: 0, runs: 0 })).toBe(
			"thinking",
		);
		expect(faceOf({ brain: brain("a", "paused"), needs: 0, runs: 3 })).toBe(
			"paused",
		);
		expect(faceOf({ brain: brain("a", "failed"), needs: 0, runs: 0 })).toBe(
			"stuck",
		);
		expect(faceOf({ brain: brain("a", "off", false), needs: 4, runs: 1 })).toBe(
			"off",
		);
	});

	test("a stopped lead outranks a waiting note, and a note outranks thinking", () => {
		expect(faceOf({ brain: brain("a", "failed"), needs: 3, runs: 0 })).toBe(
			"stuck",
		);
		expect(faceOf({ brain: brain("a", "turn"), needs: 1, runs: 0 })).toBe(
			"waiting",
		);
	});

	test("with no brain row at all the desk still shows what the records say", () => {
		expect(faceOf({ brain: undefined, needs: 0, runs: 0 })).toBe("resting");
		expect(faceOf({ brain: undefined, needs: 2, runs: 0 })).toBe("waiting");
	});

	test("the words are plain and carry no strong status claim", () => {
		for (const face of [
			"resting",
			"working",
			"waiting",
			"thinking",
			"paused",
			"stuck",
			"off",
		] as const) {
			const words = faceLabel(face, { needs: 2, runs: 1 });
			expect(words).not.toMatch(
				/verified|merged|deployed|healthy|passing|fixed/i,
			);
		}
		expect(faceLabel("working", { needs: 0, runs: 1 })).toBe("1 agent working");
		expect(faceLabel("working", { needs: 0, runs: 3 })).toBe(
			"3 agents working",
		);
	});
});

describe("the strip", () => {
	const view = deskStripView({
		projects: [{ name: "harbor" }, { name: "orders" }, { name: "quiet" }],
		brains: [brain("harbor", "idle"), brain("orders", "idle")],
		runs: [
			{ project: "harbor", runId: "r1", state: "running" },
			{ project: "orders", runId: "r2", state: "running" },
			{ project: "orders", runId: "r3", state: "running" },
			{ project: "gone", runId: "r4", state: "running" },
		],
		inbox: [{ project: "harbor" }, { project: "harbor" }, { project: "gone" }],
	});

	test("one tab per attached project, in the owner's order, with its counts", () => {
		expect(view.tabs.map((t) => [t.project, t.face, t.needs, t.runs])).toEqual([
			["harbor", "waiting", 2, 1],
			["orders", "working", 0, 2],
			["quiet", "resting", 0, 0],
		]);
	});

	test("the pile is the inbox's own length, including a desk that is no longer attached", () => {
		expect(view.needsTotal).toBe(3);
		expect(view.runsTotal).toBe(4);
	});

	test("with nothing loaded the strip is empty, not an error", () => {
		const empty = deskStripView({
			projects: undefined,
			brains: undefined,
			runs: undefined,
			inbox: undefined,
		});
		expect(empty).toEqual({
			tabs: [],
			listed: false,
			counted: false,
			needsTotal: 0,
			pausesTotal: 0,
			runsTotal: 0,
			reviewsTotal: 0,
			openTotal: 0,
		});
	});
});

describe("a spending pause rings the notes", () => {
	const view = (attention: "act" | "know", paused: boolean) =>
		deskStripView({
			projects: [{ name: "a" }],
			runs: [],
			inbox: [{ project: "a", kind: "budget", attention }],
			brains: paused
				? [
						{
							project: "a",
							enabled: true,
							state: "paused",
							failures: 0,
							error: null,
						},
					]
				: [],
		});

	test("the desk waits on you even when the pause put its lead on hold", () => {
		expect(view("act", true).tabs[0]).toMatchObject({
			face: "waiting",
			label: "Waiting at a spending limit",
		});
		expect(view("act", false).pausesTotal).toBe(1);
	});

	test("a note only to read rings nothing", () => {
		expect(view("know", true).tabs[0]?.face).toBe("paused");
		expect(view("know", false).pausesTotal).toBe(0);
	});
});

describe("a note that was set aside", () => {
	test("is not counted as waiting for you: no ring, no pile, no number", () => {
		const view = deskStripView({
			projects: [{ name: "harbor" }],
			brains: [brain("harbor", "idle")],
			runs: [],
			inbox: [{ project: "harbor", deferred: true }],
		});
		expect(view.needsTotal).toBe(0);
		expect(view.tabs[0]).toMatchObject({ needs: 0, face: "resting" });
	});
});

describe("does the strip overflow? (the room More takes counts as room while it is there)", () => {
	test("everything fits: no More", () => {
		expect(stripOverflows({ content: 500, visible: 500, moreSpace: 0 })).toBe(
			false,
		);
		expect(stripOverflows({ content: 500.4, visible: 500, moreSpace: 0 })).toBe(
			false,
		);
	});
	test("it does not fit: More", () => {
		expect(stripOverflows({ content: 501, visible: 500, moreSpace: 0 })).toBe(
			true,
		);
	});
	test("with More up, it stays only if the desks would not fit in the room More gives back, so it can never flicker", () => {
		// 560px of desks, 480 while More (80) is up: without More there are 560, so they fit
		expect(stripOverflows({ content: 560, visible: 480, moreSpace: 80 })).toBe(
			false,
		);
		expect(stripOverflows({ content: 561, visible: 480, moreSpace: 80 })).toBe(
			true,
		);
		// the two answers agree at the boundary: shown -> hidden -> still hidden
		for (let content = 400; content < 700; content++) {
			const up = stripOverflows({ content, visible: 480, moreSpace: 80 });
			const down = stripOverflows({
				content,
				visible: Math.min(content, 560),
				moreSpace: 0,
			});
			expect(down).toBe(up);
		}
	});
	test("nothing laid out is not an overflow", () => {
		expect(stripOverflows({ content: 0, visible: 0, moreSpace: 0 })).toBe(
			false,
		);
	});
});

describe("which desks are out of view", () => {
	/** Five desks of 100px, side by side from the content's start. */
	const boxes = ["a", "b", "c", "d", "e"].map((project, i) => ({
		project,
		left: i * 100,
		width: 100,
	}));
	test("at the start, with more to the right: what is past the edge or under its fade", () => {
		expect(
			desksOutOfView(boxes, { scrollLeft: 0, width: 324, content: 500 }),
		).toEqual(["d", "e"]);
		// one pixel under the fade is not fully shown
		expect(
			desksOutOfView(boxes, { scrollLeft: 0, width: 323, content: 500 }),
		).toEqual(["c", "d", "e"]);
	});
	test("scrolled to the middle: both sides", () => {
		expect(
			desksOutOfView(boxes, { scrollLeft: 150, width: 250, content: 500 }),
		).toEqual(["a", "b", "d", "e"]);
	});
	test("at the end there is no fade at the right, so the last desk counts as shown", () => {
		expect(
			desksOutOfView(boxes, { scrollLeft: 200, width: 300, content: 500 }),
		).toEqual(["a", "b", "c"]);
	});
	test("a narrower fade (the phone) takes less of the row", () => {
		expect(
			desksOutOfView(boxes, { scrollLeft: 0, width: 310, content: 500 }, 10),
		).toEqual(["d", "e"]);
		expect(
			desksOutOfView(boxes, { scrollLeft: 0, width: 310, content: 500 }),
		).toEqual(["c", "d", "e"]);
		expect(stripReveal(0, 120, 100, 100, 500, 10)).toBe(90);
	});
	test("a sub-pixel is not 'out of view'", () => {
		expect(
			desksOutOfView(boxes, { scrollLeft: 0.4, width: 500, content: 500 }),
		).toEqual([]);
	});
});

describe("keeping the desk you are at in view", () => {
	test("already clear of the fades: stays", () => {
		expect(stripReveal(0, 300, 100, 80, 500)).toBe(0);
	});
	test("past an edge: the least scroll that shows it clear of that fade", () => {
		expect(stripReveal(0, 300, 320, 80, 700)).toBe(124);
		expect(stripReveal(400, 300, 100, 80, 700)).toBe(76);
	});
	test("the first and the last desk go to the very end of the row, where there is no fade", () => {
		expect(stripReveal(200, 300, 0, 80, 700)).toBe(0);
		expect(stripReveal(0, 300, 620, 80, 700)).toBe(400);
	});
	test("a row narrower than the desk and its fades centres it, and asking again changes nothing", () => {
		const once = stripReveal(0, 90, 300, 100, 700);
		expect(once).toBe(305);
		expect(stripReveal(once, 90, 300, 100, 700)).toBe(once);
	});
});

describe("the tab title", () => {
	test("a project's name reaches the title sanitised", () => {
		expect(tabTitle(0, "har\u202ebor\u200b")).toBe("harbor · mfw");
	});
});

describe("the tab title", () => {
	test("the count of notes leads it", () => {
		expect(tabTitle(0, null)).toBe("mfw");
		expect(tabTitle(0, "harbor")).toBe("harbor · mfw");
		expect(tabTitle(3, "harbor")).toBe("(3) harbor · mfw");
		expect(tabTitle(2, null)).toBe("(2) mfw");
	});
});

describe("tab order", () => {
	const projects = [
		{ name: "orders" },
		{ name: "harbor" },
		{ name: "northwind" },
	];
	test("tabs keep the host's order whatever is busy, waiting or open", () => {
		const view = deskStripView({
			projects,
			runs: [{ project: "northwind", runId: "r1", state: "running" }],
			inbox: [{ project: "harbor" }],
			brains: [],
		});
		expect(view.tabs.map((t) => t.project)).toEqual([
			"orders",
			"harbor",
			"northwind",
		]);
	});

	test("the view says whether the desks have been read yet: none read is not 'no desks'", () => {
		const unread = deskStripView({
			projects: undefined,
			runs: [],
			inbox: [],
			brains: [],
		});
		expect(unread.listed).toBe(false);
		const empty = deskStripView({
			projects: [],
			runs: undefined,
			inbox: undefined,
			brains: undefined,
		});
		expect(empty.listed).toBe(true);
		expect(empty.tabs).toEqual([]);
	});
});

describe("a note is never missed, whatever the lead is doing", () => {
	const leads = {
		idle: { enabled: true, state: "idle" },
		paused: { enabled: true, state: "paused" },
		"not set up": { enabled: false, state: "off" },
		off: { enabled: true, state: "off" },
		failed: { enabled: true, state: "failed" },
		"no record": null,
	} as const;
	const view = (lead: keyof typeof leads, notes: number, deferred = false) => {
		const brain = leads[lead];
		return deskStripView({
			projects: [{ name: "harbor" }],
			runs: [],
			inbox: Array.from({ length: notes }, () => ({
				project: "harbor",
				deferred,
			})),
			brains: brain
				? [{ project: "harbor", failures: 0, error: null, ...brain }]
				: [],
		}).tabs[0] as DeskTab;
	};

	for (const lead of Object.keys(leads) as (keyof typeof leads)[]) {
		test(`${lead}: one note rings and is said as waiting; two are counted`, () => {
			for (const n of [1, 2]) {
				const tab = view(lead, n);
				expect(deskWaits(tab)).toBe(true);
				expect(tab.label).toMatch(
					n === 1
						? /Has a question for you|\b1 waiting/
						: /2 things for you|\b2 waiting/,
				);
			}
		});

		test(`${lead}: with no note, or one set aside, no note is claimed`, () => {
			for (const tab of [view(lead, 0), view(lead, 1, true)]) {
				// a stopped lead waits on the owner by itself, as it always has
				expect(deskWaits(tab)).toBe(lead === "failed");
				expect(tab.label).not.toMatch(/waiting|question|for you$/);
			}
		});
	}
});

describe("a waiting desk is told by its face's ring", () => {
	test("the ring is drawn at tab size (about 1.5px at 20px), not left a hairline", async () => {
		const css = await Bun.file(new URL("./shell.css", import.meta.url)).text();
		const rule = /\.dk-miniface \.dk-face__ring\s*\{([^}]*)\}/.exec(css)?.[1];
		expect(rule).toBeDefined();
		const w = Number(/stroke-width:\s*([\d.]+)/.exec(rule ?? "")?.[1]);
		// 100-unit face drawn at 20px: 1 unit = 0.2px.
		expect(w * 0.2).toBeGreaterThanOrEqual(1.3);
		expect(rule).toContain("opacity: 1");
	});
});

describe("the tab row fades where more desks are beyond the edge", () => {
	test("nothing to scroll: no fade; scrolled: a fade at the side with more", () => {
		expect(scrollEdges(0, 300, 300)).toEqual({ start: false, end: false });
		expect(scrollEdges(0, 300, 520)).toEqual({ start: false, end: true });
		expect(scrollEdges(110, 300, 520)).toEqual({ start: true, end: true });
		expect(scrollEdges(220, 300, 520)).toEqual({ start: true, end: false });
		// sub-pixel rounding at the far end is not "more"
		expect(scrollEdges(219.6, 300, 520)).toEqual({ start: true, end: false });
	});

	test("with 3 desks (about 340px of tabs) and with 7 (about 700px) in a 190px phone row, the overflow is announced at the end", () => {
		for (const width of [340, 700])
			expect(scrollEdges(0, 190, width).end).toBe(true);
	});

	test("the stylesheet fades the scrolling row at both edges", async () => {
		const css = await Bun.file(new URL("./shell.css", import.meta.url)).text();
		expect(css).toContain('.dk-chrome__desks[data-fade-end="true"]');
		expect(css).toContain('.dk-chrome__desks[data-fade-start="true"]');
		expect(css).toContain("overflow-x: auto");
	});
});
