import { describe, expect, test } from "bun:test";
import type { InboxItem, InboxKind } from "@mfw/daemon/inbox";
import { pickNote as daemonPickNote } from "@mfw/daemon/lead/glance";
import { compareNotes } from "@mfw/daemon/lead/note-order";
import { foldedLine, groupNotes, heldBackLine, pickNote } from "./pickNote";

let n = 0;
function item(over: Partial<InboxItem> & { kind?: InboxKind } = {}): InboxItem {
	n += 1;
	return {
		id: `i${n}`,
		project: "harbor",
		kind: "review",
		severity: "attention",
		attention: "act",
		title: "t",
		detail: "d",
		ref: "brain",
		ts: 1000 + n,
		...over,
	};
}

const ids = (list: InboxItem[]) => list.map((i) => i.id);

describe("a long wait's note is on the desk, and asks for nothing", () => {
	const wait = () =>
		item({
			id: "w",
			kind: "login_wait",
			severity: "info",
			attention: "know",
		});

	test("with nothing to answer it is the one note, shown without a click", () => {
		const failed = item({ id: "f", kind: "failed_run", attention: "know" });
		const p = pickNote([failed, wait()]);
		expect(p.note?.id).toBe("w");
		expect(ids(p.reading)).toEqual(["f"]);
		expect(p.folded).toEqual([]);
	});

	test("anything that needs the owner comes first, and the wait stays to be read", () => {
		const p = pickNote([wait(), item({ id: "a" })]);
		expect(p.note?.id).toBe("a");
		expect(ids(p.reading)).toEqual(["w"]);
	});
});

describe("pickNote", () => {
	test("nothing to answer: no note, nothing folded", () => {
		const p = pickNote([]);
		expect(p).toEqual({
			note: null,
			folded: [],
			heldBack: [],
			reading: [],
			aside: [],
		});
	});

	test("exactly one note is prominent; the rest are folded behind it, in order", () => {
		const a = item({ id: "a", ts: 5 });
		const b = item({ id: "b", ts: 3 });
		const c = item({ id: "c", ts: 4 });
		const p = pickNote([a, b, c]);
		expect(p.note?.id).toBe("b");
		expect(ids(p.folded)).toEqual(["c", "a"]);
	});

	test("critical beats everything, even a newer ask-first decision", () => {
		const decision = item({ id: "d", kind: "brain_decision", ts: 1 });
		const critical = item({ id: "x", severity: "critical", ts: 999 });
		expect(pickNote([decision, critical]).note?.id).toBe("x");
	});

	test("the lead's held decision comes before an agent's question, which comes before the rest", () => {
		const rest = item({ id: "r", kind: "review", ts: 1 });
		const ask = item({ id: "q", kind: "needs_answer", ts: 2 });
		const decision = item({ id: "d", kind: "brain_decision", ts: 3 });
		const p = pickNote([rest, ask, decision]);
		expect([p.note?.id, ...ids(p.folded)]).toEqual(["d", "q", "r"]);
	});

	test("ask-first comes before notify-after by the card's right, whatever the age", () => {
		const reads = item({ id: "n", ts: 1, card: card("notify_after") });
		const asks = item({ id: "a", ts: 900, card: card("ask_first") });
		const p = pickNote([reads, asks]);
		expect(p.note?.id).toBe("a");
		expect(ids(p.folded)).toEqual(["n"]);
	});

	test("oldest first, then id: ties never depend on the order items arrive in", () => {
		const a = item({ id: "b", ts: 5 });
		const b = item({ id: "a", ts: 5 });
		const c = item({ id: "c", ts: 5 });
		const orders = [
			[a, b, c],
			[c, b, a],
			[b, a, c],
		];
		for (const order of orders) {
			const p = pickNote(order);
			expect([p.note?.id, ...ids(p.folded)]).toEqual(["a", "b", "c"]);
		}
	});

	test("held-back items are never the note, and come out in release order", () => {
		const shown = item({ id: "s", ts: 50 });
		const h2 = item({ id: "h2", ts: 1, heldBack: true, heldRank: 1 });
		const h1 = item({ id: "h1", ts: 99, heldBack: true, heldRank: 0 });
		const p = pickNote([h2, shown, h1]);
		expect(p.note?.id).toBe("s");
		expect(p.folded).toEqual([]);
		expect(ids(p.heldBack)).toEqual(["h1", "h2"]);
	});

	test("with only held-back items there is no note, and they stay answerable behind a line", () => {
		const p = pickNote([item({ id: "h", heldBack: true, heldRank: 0 })]);
		expect(p.note).toBeNull();
		expect(ids(p.heldBack)).toEqual(["h"]);
	});

	test("items to read are never the note; ambient items are not listed", () => {
		const read = item({ id: "k", attention: "know", severity: "info" });
		const quiet = item({ id: "m", attention: "ambient", severity: "info" });
		const p = pickNote([read, quiet]);
		expect(p.note).toBeNull();
		expect(ids(p.reading)).toEqual(["k"]);
		expect(ids(p.folded)).toEqual([]);
	});

	test("a project argument narrows to that desk", () => {
		const mine = item({ id: "m", project: "harbor", ts: 9 });
		const other = item({ id: "o", project: "orders", ts: 1 });
		expect(pickNote([mine, other], "harbor").note?.id).toBe("m");
		expect(pickNote([mine, other]).note?.id).toBe("o");
	});

	test("it does not reorder or change its input", () => {
		const list = [item({ ts: 9 }), item({ ts: 1 })];
		const copy = [...list];
		pickNote(list);
		expect(list).toEqual(copy);
	});

	test("it agrees with the daemon's own pick, which the narration names", () => {
		const list = [
			item({ id: "1", kind: "needs_answer", ts: 8 }),
			item({ id: "2", kind: "brain_decision", ts: 20 }),
			item({ id: "3", ts: 2 }),
			item({ id: "4", heldBack: true, ts: 1 }),
			item({ id: "5", severity: "critical", ts: 99 }),
			item({ id: "6", kind: "review", attention: "know", ts: 1 }),
		];
		const web = pickNote(list);
		const daemon = daemonPickNote(list);
		expect(web.note?.id).toBe(daemon.note?.id);
		expect(web.folded.length + web.heldBack.length).toBe(daemon.folded);
		expect(
			[...list].filter((i) => i.attention === "act").sort(compareNotes)[0]?.id,
		).toBe("5");
	});
});

describe("groupNotes", () => {
	test("the current desk first, the others by name, empty desks left out", () => {
		const list = [
			item({ id: "z", project: "zebra" }),
			item({ id: "o", project: "orders" }),
			item({ id: "h", project: "harbor" }),
			item({
				id: "q",
				project: "quiet",
				attention: "ambient",
				severity: "info",
			}),
		];
		expect(groupNotes(list, "orders").map((g) => g.project)).toEqual([
			"orders",
			"harbor",
			"zebra",
		]);
		expect(groupNotes(list, null).map((g) => g.project)).toEqual([
			"harbor",
			"orders",
			"zebra",
		]);
	});

	test("one desk lists its note, the others, the held back, then those to read", () => {
		const list = [
			item({ id: "r", attention: "know", severity: "info" }),
			item({ id: "h", heldBack: true, heldRank: 0 }),
			item({ id: "b", ts: 2 }),
			item({ id: "a", ts: 1 }),
		];
		const [g] = groupNotes(list, "harbor");
		expect(ids(g?.all ?? [])).toEqual(["a", "b", "h", "r"]);
	});
});

describe("the lines", () => {
	test("say the count in the lead's words", () => {
		expect(foldedLine(1)).toBe("One more can wait.");
		expect(foldedLine(3)).toBe("3 more can wait.");
		expect(heldBackLine(1)).toBe("I held back one smaller thing. Show it");
		expect(heldBackLine(2)).toBe("I held back 2 smaller things. Show them");
	});
});

function card(right: "ask_first" | "notify_after") {
	return {
		generic: false,
		from: "From mfw",
		look: "decide" as const,
		title: "x",
		why: "y",
		right,
		actionClass: null,
		critical: false,
		options: [],
		facts: [],
		quotes: [],
		leadReason: null,
	};
}
