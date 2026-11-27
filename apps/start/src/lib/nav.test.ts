import { afterEach, describe, expect, test } from "bun:test";
import { setScaffoldFromServer } from "../desk/shell/scaffold-flag";
import { scaffoldPath } from "../desk/shell/scaffold-links";
import { dockOnBoard } from "./nav";

afterEach(() => setScaffoldFromServer(false));

/** Where a card chosen on the board goes when the task docks beside it: through `useGo`, which applies `scaffoldPath`. */
describe("a task docked from the board stays on the board it was chosen on", () => {
	test("the board that is open keeps its filters; the card is docked", () => {
		setScaffoldFromServer(true);
		const to = scaffoldPath(
			dockOnBoard(
				"harbor",
				"/_scaffold/p/harbor/board",
				{ q: "retry", priority: "high", node: "task:OLD", tab: "changes" },
				"H-1",
			),
		);
		// Without the scaffold prefix this URL is "This view is being rebuilt", and the task is nowhere.
		expect(to.startsWith("/_scaffold/p/harbor/board?")).toBe(true);
		const query = new URLSearchParams(to.slice(to.indexOf("?")));
		expect(query.get("q")).toBe("retry");
		expect(query.get("priority")).toBe("high");
		expect(query.get("node")).toBe("task:H-1");
		expect(query.get("tab")).toBeNull();
	});

	test("from anywhere else it is the plain board with the card docked", () => {
		expect(dockOnBoard("harbor", "/p/harbor", { q: "x" }, "H-2")).toBe(
			"/p/harbor/board?node=task:H-2",
		);
	});
});
