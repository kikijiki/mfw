import type { DeskSplit } from "./useDeskLayout";

/** A divider for a hand-built layout in a render test: it moves nowhere unless a test says so. */
export const testSplit = (over: Partial<DeskSplit> = {}): DeskSplit => ({
	enabled: true,
	min: 300,
	max: 864,
	sitting: 567,
	applied: false,
	ease: false,
	startResize: () => {},
	resizeTo: () => {},
	reset: () => {},
	...over,
});
