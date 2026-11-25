import type { Screen } from "../shell/screen";
import type { PlanViewState } from "./PlanScreen";

type PlanScreenValue = Extract<Screen, { kind: "plan" }>;

/** What the plan shows for a URL: the lens, the epic opened, the card pointed at, an open fold. */
export function viewOfScreen(screen: PlanScreenValue): PlanViewState {
	if (screen.around)
		return { lens: "around", focus: null, around: screen.around, expand: null };
	return {
		lens: screen.lens ?? "now",
		focus: screen.focus ?? null,
		around: null,
		expand: screen.expand ?? null,
	};
}

/** The URL for a view: each distinct view is its own history entry, so Back and Forward move inside the plan. */
export function screenOfView(v: PlanViewState): PlanScreenValue {
	if (v.lens === "around" && v.around)
		return { kind: "plan", around: v.around };
	return {
		kind: "plan",
		...(v.lens === "epics" ? { lens: "epics" as const } : {}),
		...(v.lens === "epics" && v.focus ? { focus: v.focus } : {}),
		...(v.expand ? { expand: v.expand } : {}),
	};
}
