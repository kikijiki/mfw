import { describe, expect, test } from "bun:test";
import {
	dropLegacySeen,
	legacySeenKey,
	migrateLegacySeen,
	planMigration,
	readLegacySeen,
	type SeenStorage,
} from "./seen";

/** A browser's localStorage, in a Map. */
function storage(initial: Record<string, string> = {}): SeenStorage & {
	items: Map<string, string>;
	removed: string[];
} {
	const items = new Map(Object.entries(initial));
	const removed: string[] = [];
	return {
		items,
		removed,
		getItem: (k) => items.get(k) ?? null,
		removeItem: (k) => {
			removed.push(k);
			items.delete(k);
		},
	};
}

const OLD = legacySeenKey("harbor");

describe("the old per-device marker", () => {
	test("it lived under one key per project", () => {
		expect(OLD).toBe("mfw:v2:history:seen:harbor");
		expect(legacySeenKey("a b")).toBe("mfw:v2:history:seen:a b");
	});

	test("reads a whole number of 0 or more; anything else reads as 0, and no key reads as none", () => {
		expect(readLegacySeen(storage({ [OLD]: "41" }), "harbor")).toBe(41);
		expect(readLegacySeen(storage({ [OLD]: "0" }), "harbor")).toBe(0);
		for (const bad of ["abc", "-3", "1.5", "", "NaN", "Infinity"])
			expect(readLegacySeen(storage({ [OLD]: bad }), "harbor")).toBe(0);
		expect(readLegacySeen(storage(), "harbor")).toBeNull();
		expect(readLegacySeen(storage({ [OLD]: "5" }), "other")).toBeNull();
	});

	test("a storage that throws is read as nothing, and a failed delete is swallowed", () => {
		const broken: SeenStorage = {
			getItem: () => {
				throw new Error("blocked");
			},
			removeItem: () => {
				throw new Error("blocked");
			},
		};
		expect(readLegacySeen(broken, "harbor")).toBeNull();
		expect(() => dropLegacySeen(broken, "harbor")).not.toThrow();
	});
});

describe("planMigration", () => {
	test("no old marker: nothing to do", () => {
		expect(planMigration({ seq: 0, latestSeq: 99 }, null)).toEqual({
			action: "none",
		});
		expect(planMigration({ seq: 40, latestSeq: 99 }, null)).toEqual({
			action: "none",
		});
	});

	test("the server has no cursor: the old marker is imported once", () => {
		expect(planMigration({ seq: 0, latestSeq: 99 }, 41)).toEqual({
			action: "import",
			seq: 41,
		});
	});

	test("the server already has a cursor: it wins, the old key is only dropped", () => {
		expect(planMigration({ seq: 7, latestSeq: 99 }, 41)).toEqual({
			action: "drop",
		});
		expect(planMigration({ seq: 100, latestSeq: 100 }, 3)).toEqual({
			action: "drop",
		});
	});

	test("an old marker past the log (a reset database) is held to the newest event, never past it", () => {
		expect(planMigration({ seq: 0, latestSeq: 20 }, 5_000)).toEqual({
			action: "import",
			seq: 20,
		});
	});

	test("an empty marker or an empty log is dropped, not imported", () => {
		expect(planMigration({ seq: 0, latestSeq: 99 }, 0)).toEqual({
			action: "drop",
		});
		expect(planMigration({ seq: 0, latestSeq: 0 }, 41)).toEqual({
			action: "drop",
		});
	});
});

describe("migrateLegacySeen: import once, then delete the key", () => {
	const ok = (marks: number[]) => async (seq: number) => {
		marks.push(seq);
		return { ok: true as const };
	};

	test("imports the marker, then deletes the key", async () => {
		const s = storage({ [OLD]: "41" });
		const marks: number[] = [];
		const done = await migrateLegacySeen({
			storage: s,
			project: "harbor",
			server: { seq: 0, latestSeq: 99 },
			mark: ok(marks),
		});
		expect(done).toBe("imported");
		expect(marks).toEqual([41]);
		expect(s.items.has(OLD)).toBe(false);
	});

	test("it is once: with the key gone a second run does nothing and marks nothing", async () => {
		const s = storage({ [OLD]: "41" });
		const marks: number[] = [];
		const args = {
			storage: s,
			project: "harbor",
			server: { seq: 0, latestSeq: 99 },
			mark: ok(marks),
		};
		await migrateLegacySeen(args);
		expect(await migrateLegacySeen(args)).toBe("none");
		expect(marks).toEqual([41]);
	});

	test("the server already has a cursor: nothing is sent, and the key is deleted unread", async () => {
		const s = storage({ [OLD]: "41" });
		const marks: number[] = [];
		const done = await migrateLegacySeen({
			storage: s,
			project: "harbor",
			server: { seq: 5, latestSeq: 99 },
			mark: ok(marks),
		});
		expect(done).toBe("dropped");
		expect(marks).toEqual([]);
		expect(s.items.has(OLD)).toBe(false);
	});

	test("offline: the mark does not get through, so the key stays for the next load", async () => {
		const s = storage({ [OLD]: "41" });
		const done = await migrateLegacySeen({
			storage: s,
			project: "harbor",
			server: { seq: 0, latestSeq: 99 },
			mark: async () => ({ ok: false, error: new Error("Failed to fetch") }),
		});
		expect(done).toBe("kept");
		expect(s.items.get(OLD)).toBe("41");
		expect(s.removed).toEqual([]);
	});

	test("only this project's key is touched", async () => {
		const other = legacySeenKey("beta");
		const s = storage({ [OLD]: "4", [other]: "9" });
		await migrateLegacySeen({
			storage: s,
			project: "harbor",
			server: { seq: 0, latestSeq: 99 },
			mark: ok([]),
		});
		expect(s.items.get(other)).toBe("9");
		expect(s.removed).toEqual([OLD]);
	});
});
