import { afterEach, describe, expect, test } from "bun:test";
import { sheetOpensOnMove } from "../shell/layout";
import { linkTo } from "../shell/scaffold-links";
import { placeOf } from "../shell/screen";
import { goToTalk } from "../shell/useDeskLayout";
import { NavToken, screenOfRef } from "./screenTurn";
import { addTurn, clearTurns, freshTurn, seeTurns } from "./turnStore";

/** Where the desk is once the router has taken `to`: what the shell compares with. */
function landed(to: string, project = "harbor"): string {
	const q = to.indexOf("?");
	const place = placeOf(q < 0 ? to : to.slice(0, q), q < 0 ? "" : to.slice(q));
	return linkTo(place.screen, place.project ?? project);
}

describe("which moves are the screen's own", () => {
	test("only the arrival at the destination the turn asked for", () => {
		const token = new NavToken();
		token.expect("/p/harbor?around=MFW-3", "/p/harbor?lens=epics");
		expect(token.take("/p/harbor?around=MFW-3")).toBe(true);
		// spent: the very next move is the owner's, however soon it comes
		expect(token.take("/p/harbor?lens=epics")).toBe(false);
	});

	test("an owner's move that lands first is the owner's, with no clock in it, and drops the token", () => {
		const token = new NavToken();
		token.expect("/p/harbor?around=MFW-3", "/p/harbor");
		expect(token.take("/p/harbor/board")).toBe(false);
		// a later, deliberate visit to that address is the owner's too
		expect(token.take("/p/harbor?around=MFW-3")).toBe(false);
	});

	test("a turn to where the screen already is moves nothing, so it expects nothing", () => {
		const token = new NavToken();
		token.expect("/p/harbor", "/p/harbor");
		expect(token.take("/p/harbor")).toBe(false);
	});

	test("with nothing asked for, every move is the owner's", () => {
		expect(new NavToken().take("/p/harbor")).toBe(false);
	});

	test("every address a turn goes to reads back as itself, so the arrival is recognised", () => {
		for (const ref of [
			"task:MFW-3",
			"run:01J",
			"decision:12",
			"group:G",
			"brain",
		]) {
			const screen = screenOfRef(ref);
			if (!screen) throw new Error(`no screen for ${ref}`);
			const to = linkTo(screen, "harbor");
			expect(landed(to)).toBe(to);
		}
	});
});

describe("the phone's sheet and a turn", () => {
	test("a move opens the sheet on a phone, except the quiet one a turn makes", () => {
		expect(sheetOpensOnMove({ phone: true, quiet: false })).toBe(true);
		expect(sheetOpensOnMove({ phone: true, quiet: true })).toBe(false);
		expect(sheetOpensOnMove({ phone: false, quiet: false })).toBe(false);
	});
});

describe("asking to talk", () => {
	const asked = (phone: boolean, sheetOpen: boolean) => {
		const did: string[] = [];
		goToTalk(
			{
				phone,
				sheetOpen,
				setSheetOpen: (open) => did.push(open ? "up" : "down"),
			},
			() => did.push("focus"),
		);
		return did;
	};

	test("under the phone's sheet: the sheet comes down first, and only then does the input take focus", async () => {
		const did = asked(true, true);
		expect(did).toEqual(["down"]);
		await Bun.sleep(150);
		expect(did).toEqual(["down", "focus"]);
	});

	test("with nothing over the conversation the input takes focus at once", () => {
		expect(asked(true, false)).toEqual(["focus"]);
		expect(asked(false, true)).toEqual(["focus"]);
	});
});

describe("the announcement the strip shows", () => {
	afterEach(() => clearTurns());
	const note = (id: string, project = "harbor") => ({
		id,
		project,
		at: 1,
		text: "I put that task on the screen.",
		back: "/p/harbor",
		to: "/p/harbor?around=MFW-3",
		fresh: true,
	});

	test("the newest turn nobody has seen, per desk", () => {
		expect(freshTurn("harbor")).toBeNull();
		addTurn(note("a1"));
		addTurn(note("a2"));
		addTurn(note("b1", "orders"));
		expect(freshTurn("harbor")?.id).toBe("a2");
		expect(freshTurn("orders")?.id).toBe("b1");
	});

	test("once seen, the strip goes back to its counts; the thread keeps the line", () => {
		addTurn(note("a1"));
		seeTurns("harbor");
		expect(freshTurn("harbor")).toBeNull();
		addTurn(note("a2"));
		expect(freshTurn("harbor")?.id).toBe("a2");
	});
});
