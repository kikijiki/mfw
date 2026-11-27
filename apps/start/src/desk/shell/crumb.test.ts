import { describe, expect, test } from "bun:test";
import { handleKeyDown, registerScope } from "../../lib/keyboard";
import { backBinding, crumbFor, crumbLabel, type Trail } from "./crumb";
import { type Place, SCREEN_KINDS, type Screen } from "./screen";

const at = (screen: Screen, project: string | null = "harbor"): Place => ({
	project,
	screen,
	scaffold: false,
});
const task = (id = "H-1"): Screen => ({ kind: "task", id });
const board = (search: Record<string, string> = {}): Screen => ({
	kind: "board",
	search,
});

/** The crumb on the last of these places, each one history entry after the one before. */
function after(...places: Place[]) {
	const trail: Trail = [...places];
	const last = places.at(-1);
	if (!last) throw new Error("no place");
	return crumbFor(last, trail, places.length - 1);
}

describe("the breadcrumb names the screen the owner came from, and goes back there", () => {
	const origins: [Screen, string][] = [
		[{ kind: "plan" }, "The plan"],
		[{ kind: "plan", lens: "epics" }, "The plan"],
		[board(), "Board"],
		[{ kind: "timeline", search: {} }, "Timeline"],
		[{ kind: "since" }, "Since you left"],
		[{ kind: "spend" }, "Spending"],
		[{ kind: "docs", splat: "" }, "Docs"],
		[{ kind: "repo", splat: "", search: {} }, "Repo"],
		[{ kind: "triggers" }, "Triggers"],
		[{ kind: "notebook" }, "The lead’s notebook"],
		[{ kind: "desk-settings" }, "Desk settings"],
		[task("H-2"), "Task"],
		[{ kind: "run", id: "r1" }, "The run"],
		[{ kind: "review", taskId: "H-2" }, "Review"],
	];
	for (const [from, name] of origins)
		test(`from ${from.kind}: “← ${name}”, one step back`, () => {
			expect(after(at(from), at(task()))).toEqual({
				name,
				to: from,
				steps: 1,
			});
		});

	test("the lens and the filters it was opened from are what it goes back to", () => {
		const from = board({ q: "retry", priority: "high" });
		expect(after(at(from), at(task()))?.to).toEqual(from);
		const lens: Screen = { kind: "plan", lens: "epics", focus: "H-9" };
		expect(after(at(lens), at(task()))?.to).toEqual(lens);
	});

	test("entries of the same page (its own tabs) are stepped over", () => {
		expect(
			after(
				at(board()),
				at(task()),
				at({ kind: "task", id: "H-1", tab: "runs" }),
			),
		).toEqual({ name: "Board", to: board(), steps: 2 });
	});

	test("a task opened from a task goes back one task", () => {
		expect(after(at(board()), at(task("A")), at(task("B")))).toMatchObject({
			name: "Task",
			steps: 1,
		});
	});

	test("the label a screen reader hears", () => {
		expect(crumbLabel("The plan")).toBe("Back to the plan");
		expect(crumbLabel("Board")).toBe("Back to Board");
		expect(crumbLabel("Since you left")).toBe("Back to Since you left");
	});
});

describe("opened by a deep link (or from another desk): the natural parent", () => {
	const parents: [Screen, string, Screen][] = [
		[task(), "Board", board()],
		[{ kind: "run", id: "r1" }, "Board", board()],
		[{ kind: "review", taskId: "H-3" }, "Task", task("H-3")],
		[{ kind: "compare", id: "g1" }, "Board", board()],
		[{ kind: "decision", id: 3 }, "The plan", { kind: "plan" }],
		[{ kind: "node", ref: "merge:1" }, "The plan", { kind: "plan" }],
	];
	for (const [screen, name, to] of parents)
		test(`${screen.kind} goes to ${name}, by navigating`, () => {
			expect(after(at(screen))).toEqual({ name, to, steps: null });
		});

	test("the previous entry on another desk, or at Home, is not gone back to", () => {
		expect(after(at(board(), "orders"), at(task()))?.steps).toBeNull();
		expect(after(at({ kind: "home" }, null), at(task()))?.steps).toBeNull();
		expect(
			after(at({ kind: "not-found" }, null), at(task()))?.steps,
		).toBeNull();
	});

	test("an entry this page never saw (a reload keeps the index, not the trail)", () => {
		const trail: Trail = [];
		trail[4] = at(task());
		expect(crumbFor(at(task()), trail, 4)?.steps).toBeNull();
	});
});

describe("a task docked beside the board or the timeline is a detail too", () => {
	const docked = board({ q: "retry", node: "task:H-1", tab: "changes" });

	test("from the board: back to the board as it was, filters and all", () => {
		expect(after(at(board({ q: "retry" })), at(docked))).toEqual({
			name: "Board",
			to: board({ q: "retry" }),
			steps: 1,
		});
	});

	test("after looking at two docked tasks, back is still the board with nothing docked", () => {
		expect(
			after(at(board()), at(board({ node: "task:A" })), at(docked))?.steps,
		).toBe(2);
	});

	test("deep link: the same board without the dock", () => {
		expect(after(at(docked))).toEqual({
			name: "Board",
			to: board({ q: "retry" }),
			steps: null,
		});
		expect(after(at({ kind: "timeline", search: { node: "run:r1" } }))).toEqual(
			{
				name: "Timeline",
				to: { kind: "timeline", search: {} },
				steps: null,
			},
		);
	});
});

describe("tab screens have no breadcrumb", () => {
	const details = new Set([
		"task",
		"run",
		"review",
		"compare",
		"decision",
		"node",
	]);
	for (const kind of SCREEN_KINDS) {
		if (details.has(kind)) continue;
		test(kind, () => {
			const screen = (
				kind === "board" || kind === "timeline" || kind === "repo"
					? { kind, search: {}, splat: "" }
					: { kind, tab: "overview", splat: "" }
			) as Screen;
			expect(after(at(task()), at(screen))).toBeNull();
		});
	}
});

describe("Escape goes back only when nothing else has a claim on it", () => {
	const press = (
		blocked: boolean,
		{ prevented = false, enabled = true } = {},
	): { ran: number; consumed: boolean } => {
		let ran = 0;
		let consumed = false;
		const dispose = registerScope([
			backBinding({
				enabled,
				run: () => ran++,
				overlayOpen: () => blocked,
			}),
		]);
		handleKeyDown({
			key: "Escape",
			defaultPrevented: prevented,
			target: null,
			preventDefault: () => {
				consumed = true;
			},
		} as unknown as KeyboardEvent);
		dispose();
		return { ran, consumed };
	};

	test("nothing open: it goes back", () => {
		expect(press(false)).toEqual({ ran: 1, consumed: true });
	});
	test("a sheet, a peek, a menu or a toast is open: the key is left to it", () => {
		expect(press(true)).toEqual({ ran: 0, consumed: false });
	});
	test("something already took this Escape (a menu that just closed)", () => {
		expect(press(false, { prevented: true })).toEqual({
			ran: 0,
			consumed: false,
		});
	});
	test("no breadcrumb, no binding", () => {
		expect(press(false, { enabled: false }).ran).toBe(0);
	});
	test("it never fires from a text field: the binding does not opt in", () => {
		expect(
			backBinding({ enabled: true, run: () => {}, overlayOpen: () => false })
				.allowInInput,
		).toBeUndefined();
	});
});
