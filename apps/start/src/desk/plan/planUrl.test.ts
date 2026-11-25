import { describe, expect, test } from "bun:test";
import { hrefOf, placeOf } from "../shell/screen";
import { NOW_VIEW, type PlanViewState } from "./PlanScreen";
import { screenOfView, viewOfScreen } from "./planUrl";

const views: PlanViewState[] = [
	NOW_VIEW,
	{ ...NOW_VIEW, expand: "done" },
	{ lens: "epics", focus: null, around: null, expand: null },
	{ lens: "epics", focus: "H-12", around: null, expand: null },
	{ lens: "epics", focus: "H-12", around: null, expand: "parked" },
	{ lens: "around", focus: null, around: "H-40", expand: null },
];

describe("the plan's view and its URL", () => {
	test("every view survives a trip through the URL, the way Back and Forward replay it", () => {
		for (const v of views) {
			const url = hrefOf(screenOfView(v), "harbor");
			const [path, search] = url.split("?");
			const place = placeOf(path as string, search);
			expect(place.screen.kind).toBe("plan");
			if (place.screen.kind !== "plan") continue;
			expect(viewOfScreen(place.screen)).toEqual(v);
		}
	});

	test("the plain plan is the plain URL, and the epics lens is its own URL", () => {
		expect(hrefOf(screenOfView(NOW_VIEW), "harbor")).toBe("/p/harbor");
		expect(hrefOf(screenOfView(views[3] as PlanViewState), "harbor")).toBe(
			"/p/harbor?lens=epics&epic=H-12",
		);
	});

	test("an epic that is opened and then left is two history entries", () => {
		const trail = [views[2], views[3], views[2]].map((v) =>
			hrefOf(screenOfView(v as PlanViewState), "harbor"),
		);
		expect(new Set(trail).size).toBe(2);
		expect(trail[0]).toBe(trail[2]);
	});
});
