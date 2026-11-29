import { describe, expect, test } from "bun:test";
import {
	AUTO_LEAN_BELOW,
	becamePhone,
	type LeanChoice,
	type LeanStorage,
	parseLeanChoice,
	readLeanChoice,
	resolveLean,
	sheetOnBecomingPhone,
	sheetStartsOpen,
	toggleLean,
	writeLeanChoice,
} from "./layout";
import { SCREEN_KINDS, type ScreenKind } from "./screen";

const memory = (): LeanStorage & { data: Map<string, string> } => {
	const data = new Map<string, string>();
	return {
		data,
		getItem: (k) => data.get(k) ?? null,
		setItem: (k, v) => void data.set(k, v),
	};
};

/** What the owner sees as they move through the desk, with the lean store the shell keeps. */
function walk(
	steps: readonly (ScreenKind | "lean")[],
	opts: { width: number; choice?: LeanChoice },
) {
	let choice: LeanChoice = opts.choice ?? "auto";
	let kind: ScreenKind = "plan";
	const seen: boolean[] = [];
	for (const step of steps) {
		if (step === "lean") {
			choice = toggleLean(resolveLean({ choice, kind, width: opts.width }));
		} else kind = step;
		seen.push(resolveLean({ choice, kind, width: opts.width }));
	}
	return seen;
}

describe("lean in: automatic only before any manual choice", () => {
	test("a run and a review open leaning in below the threshold, the plan does not", () => {
		const w = AUTO_LEAN_BELOW - 1;
		expect(resolveLean({ choice: "auto", kind: "run", width: w })).toBe(true);
		expect(resolveLean({ choice: "auto", kind: "review", width: w })).toBe(
			true,
		);
		expect(resolveLean({ choice: "auto", kind: "plan", width: w })).toBe(false);
		expect(resolveLean({ choice: "auto", kind: "board", width: w })).toBe(
			false,
		);
	});

	test("on a wide window nothing leans in by itself", () => {
		for (const kind of SCREEN_KINDS)
			expect(
				resolveLean({ choice: "auto", kind, width: AUTO_LEAN_BELOW }),
			).toBe(false);
	});

	test("leaning in stays in through tab changes", () => {
		const seen = walk(["lean", "board", "timeline", "docs", "plan", "run"], {
			width: 1200,
		});
		expect(seen).toEqual([true, true, true, true, true, true]);
	});

	test("sitting back stays back, even on a screen that would lean in by itself", () => {
		// Leaning is on for a run (auto), the owner sits back, and every later run stays back.
		const seen = walk(["run", "lean", "plan", "run", "review", "board"], {
			width: 1200,
		});
		expect(seen).toEqual([true, false, false, false, false, false]);
	});

	test("the owner can change their mind and the new choice sticks too", () => {
		const seen = walk(
			["lean", "board", "lean", "run", "plan", "lean", "docs"],
			{
				width: 1200,
			},
		);
		expect(seen).toEqual([true, true, false, false, false, true, true]);
	});

	test("pressing lean on an auto-lean screen sits back, it does not return to automatic", () => {
		expect(toggleLean(true)).toBe("out");
		expect(toggleLean(false)).toBe("in");
	});

	test("a manual choice wins at every width and on every screen", () => {
		for (const kind of SCREEN_KINDS)
			for (const width of [390, 1200, 2400]) {
				expect(resolveLean({ choice: "in", kind, width })).toBe(true);
				expect(resolveLean({ choice: "out", kind, width })).toBe(false);
			}
	});
});

describe("the choice is remembered on this device", () => {
	test("nothing is stored until the owner chooses, then it reads back", () => {
		const store = memory();
		expect(readLeanChoice(store)).toBe("auto");
		writeLeanChoice(store, "auto");
		expect(store.data.size).toBe(0);
		writeLeanChoice(store, "in");
		expect(readLeanChoice(store)).toBe("in");
		writeLeanChoice(store, "out");
		expect(readLeanChoice(store)).toBe("out");
	});

	test("a reload keeps the choice across screens", () => {
		const store = memory();
		writeLeanChoice(store, "out");
		const after = walk(["run", "review"], {
			width: 1200,
			choice: readLeanChoice(store),
		});
		expect(after).toEqual([false, false]);
	});

	test("storage that throws, or garbage in it, is automatic and never a crash", () => {
		const broken: LeanStorage = {
			getItem: () => {
				throw new Error("blocked");
			},
			setItem: () => {
				throw new Error("blocked");
			},
		};
		expect(readLeanChoice(broken)).toBe("auto");
		expect(() => writeLeanChoice(broken, "in")).not.toThrow();
		expect(readLeanChoice(null)).toBe("auto");
		expect(parseLeanChoice("sideways")).toBe("auto");
		expect(parseLeanChoice(null)).toBe("auto");
	});
});

describe("the phone's sheet", () => {
	test("a deep link opens it; the plan and Home do not", () => {
		expect(sheetStartsOpen("run")).toBe(true);
		expect(sheetStartsOpen("board")).toBe(true);
		expect(sheetStartsOpen("plan")).toBe(false);
		expect(sheetStartsOpen("home")).toBe(false);
	});

	test("a window narrowed to a phone shows the open screen as the sheet, open: what was docked is not put away", () => {
		for (const kind of SCREEN_KINDS)
			expect(sheetOnBecomingPhone({ kind, typing: false })).toBe(
				sheetStartsOpen(kind),
			);
		expect(sheetOnBecomingPhone({ kind: "task", typing: false })).toBe(true);
	});

	test("unless the owner is in the middle of typing to the lead: the sheet would cover what they are writing", () => {
		expect(sheetOnBecomingPhone({ kind: "task", typing: true })).toBe(false);
	});

	test("only a crossing from desktop to phone counts, not the first read of the window", () => {
		expect(becamePhone(null, true)).toBe(false);
		expect(becamePhone(true, true)).toBe(false);
		expect(becamePhone(true, false)).toBe(false);
		expect(becamePhone(false, false)).toBe(false);
		expect(becamePhone(false, true)).toBe(true);
	});
});
