import { describe, expect, test } from "bun:test";
import {
	type DeskTab,
	deskStripView,
	faceLabel,
	faceOf,
	INLINE_DESKS,
	type StripBrain,
	splitStrip,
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
			{ project: "harbor", runId: "r1" },
			{ project: "orders", runId: "r2" },
			{ project: "orders", runId: "r3" },
			{ project: "gone", runId: "r4" },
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
		expect(empty).toEqual({ tabs: [], needsTotal: 0, runsTotal: 0 });
	});
});

describe("many desks", () => {
	const tab = (project: string, face: DeskTab["face"]): DeskTab => ({
		project,
		face,
		needs: face === "waiting" ? 1 : 0,
		runs: 0,
		label: face,
	});
	const many = Array.from({ length: 10 }, (_, i) => tab(`d${i}`, "resting"));

	test("up to the limit, every desk is inline", () => {
		const r = splitStrip(many.slice(0, INLINE_DESKS), null);
		expect(r.folded).toEqual([]);
		expect(r.shown).toHaveLength(INLINE_DESKS);
	});

	test("past it, the rest fold, but the current desk stays inline", () => {
		const r = splitStrip(many, "d9");
		expect(r.shown).toHaveLength(INLINE_DESKS);
		expect(r.shown.map((t) => t.project)).toContain("d9");
		expect(r.shown.length + r.folded.length).toBe(10);
	});

	test("a desk whose lead is waiting for you is never folded away", () => {
		const list = many.map((t) =>
			t.project === "d8" ? tab("d8", "waiting") : t,
		);
		const r = splitStrip(list, "d0");
		expect(r.shown.map((t) => t.project)).toContain("d8");
		expect(r.folded.map((t) => t.project)).not.toContain("d8");
	});

	test("shown keeps the owner's order", () => {
		const r = splitStrip(many, "d9");
		const names = r.shown.map((t) => t.project);
		expect(names).toEqual([...names].sort());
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
