import { afterEach, describe, expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { type BrainUnit, brainUnit } from "./support/brain-unit.ts";
import { u as cp } from "./support/hostile.ts";

/**
 * An acting turn reads a long card shortened. Whatever it writes back, the
 * stored card keeps every byte it did not mean to change: the host refuses to
 * replace a field it had to shorten, never saves its own mark, and applies an
 * append or an edit of named entries to what is STORED.
 */

let unit: BrainUnit | undefined;
afterEach(async () => {
	await unit?.cleanup();
	unit = undefined;
});

const BODY_MARK = "… [clipped]";
const TITLE_MARK = "… [title clipped]";

const numbered = (n: number, word: string) =>
	Array.from({ length: n }, (_, i) => `${word} ${String(i).padStart(3, "0")}`);

/** Text whose every stretch is different, so a cut anywhere shows. */
const long = (n: number) => {
	let out = "";
	for (let i = 0; out.length < n; i++) out += `line ${i} of the card.\n`;
	return `${out.slice(0, n - 1)}.`;
};

async function acting() {
	const u = await brainUnit();
	unit = u;
	await u.runtime.tick();
	await u.human("tidy the cards");
	await u.runtime.tick();
	const turnRunId = u.launched[0]?.runId ?? "";
	expect(turnRunId).not.toBe("");
	return { u, turnRunId };
}

type Card = NonNullable<Awaited<ReturnType<BrainUnit["tasks"]["get"]>>>;
interface Read {
	title: string;
	body: string;
	rev: number;
	labels: string[];
	owns: string[];
	depends_on: string[];
	acceptance: unknown[];
	verification: { verifier: string; checks: unknown[] } | null;
	shortened?: { field: string; stored: number; shown: number }[];
}

async function stored(u: BrainUnit, id: string): Promise<Card> {
	const card = await u.tasks.get(id);
	if (!card) throw new Error("no card");
	return card;
}

const fileOf = (u: BrainUnit, id: string) =>
	readFile(u.tasks.store.get(id)?.path ?? "", "utf8");

async function make(
	u: BrainUnit,
	input: Partial<Parameters<BrainUnit["tasks"]["create"]>[0]> = {},
) {
	const made = await u.tasks.create(
		{
			title: "A card",
			status: "ready",
			...input,
		},
		{ by: "owner" },
	);
	return stored(u, made.id);
}

async function readCard(u: BrainUnit, turnRunId: string, id: string) {
	return (await u.runtime.reads.read(
		"task",
		{ id },
		{ turnRunId },
	)) as unknown as Read;
}

const write = (
	u: BrainUnit,
	turnRunId: string,
	id: string,
	rev: number,
	patch: Record<string, unknown>,
) =>
	u.runtime.actions.act({
		turnRunId,
		tool: "update_task",
		args: { rationale: "tidying", id, baseRev: rev, patch },
	});

/** The write is refused, says why, and the card's file is byte for byte what it was. */
async function refused(
	u: BrainUnit,
	turnRunId: string,
	id: string,
	patch: Record<string, unknown>,
	code = "shortened_field",
) {
	const before = await fileOf(u, id);
	const read = await readCard(u, turnRunId, id);
	const out = await write(u, turnRunId, id, read.rev, patch);
	expect([out.status, out.rejection?.code]).toEqual(["rejected", code]);
	expect(await fileOf(u, id)).toBe(before);
	return out.rejection;
}

const check = (run: string) => ({ run, expect_exit: 0 });
const plan = (runs: string[]) => ({
	verifier: "deterministic" as const,
	checks: runs.map(check),
});

describe("the verifier's table: nothing a shortened read leads to is saved", () => {
	test("a 30,000-character body written back as shown, mark and all", async () => {
		const { u, turnRunId } = await acting();
		const card = await make(u, { body: long(30_000) });
		const read = await readCard(u, turnRunId, card.id);
		expect(read.body.endsWith(BODY_MARK)).toBe(true);
		const no = await refused(u, turnRunId, card.id, { body: read.body });
		expect(no?.message).toContain("never saved");
		expect((await stored(u, card.id)).body).toBe(card.body);
	});

	test("the same body without the mark", async () => {
		const { u, turnRunId } = await acting();
		const card = await make(u, { body: long(30_000) });
		const read = await readCard(u, turnRunId, card.id);
		const no = await refused(u, turnRunId, card.id, {
			body: read.body.slice(0, -BODY_MARK.length),
		});
		expect(no?.message).toContain(
			"That field was shown shortened, so I can't replace it; append or edit named items instead",
		);
		expect(no?.message).toContain("body");
		expect((await stored(u, card.id)).body).toBe(card.body);
	});

	test("a new heading and 19,000 characters it read", async () => {
		const { u, turnRunId } = await acting();
		const card = await make(u, { body: long(30_000) });
		const read = await readCard(u, turnRunId, card.id);
		await refused(u, turnRunId, card.id, {
			body: `# Plan\n\n${read.body.slice(0, 19_000)}`,
		});
		expect((await stored(u, card.id)).body).toBe(card.body);
	});

	test("a 900-character title, written back as the 200 it saw", async () => {
		const { u, turnRunId } = await acting();
		const card = await make(u, { title: long(900).replaceAll("\n", " ") });
		const read = await readCard(u, turnRunId, card.id);
		expect(read.title.endsWith(TITLE_MARK)).toBe(true);
		const seen = read.title.slice(0, -TITLE_MARK.length);
		await refused(u, turnRunId, card.id, { title: seen });
		await refused(u, turnRunId, card.id, { title: "A shorter name" });
		expect((await stored(u, card.id)).title).toBe(card.title);
	});

	test("a title one character past the cap is shortened, says so, and stays", async () => {
		const { u, turnRunId } = await acting();
		const card = await make(u, {
			title: `${"t".repeat(199)}${cp(0x1f600)}X`,
		});
		const read = await readCard(u, turnRunId, card.id);
		expect(read.title).toBe(`${"t".repeat(199)}${cp(0x1f600)}${TITLE_MARK}`);
		expect(read.shortened).toContainEqual(
			expect.objectContaining({ field: "title", stored: 201, shown: 200 }),
		);
		await refused(u, turnRunId, card.id, { title: "t".repeat(199) });
		await refused(u, turnRunId, card.id, { title: read.title });
		expect((await stored(u, card.id)).title).toBe(card.title);
	});

	const lists = [
		{
			field: "acceptance",
			card: () => ({
				criteria: numbered(150, "criterion").map((text) => ({ text })),
			}),
		},
		{
			field: "verification",
			card: () => ({ verification: plan(numbered(150, "echo")) }),
		},
		{ field: "labels", card: () => ({ labels: numbered(150, "label") }) },
	] as const;

	for (const { field, card: input } of lists) {
		test(`150 ${field} entries: the read says so, and writing the list it saw deletes nothing`, async () => {
			const { u, turnRunId } = await acting();
			const card = await make(u, input());
			const read = await readCard(u, turnRunId, card.id);
			expect(read.shortened).toContainEqual(
				expect.objectContaining({ field, stored: 150, shown: 100 }),
			);
			const list = (
				field === "verification" ? read.verification?.checks : read[field]
			) as unknown[];
			// The list itself says what was left off.
			expect(list).toHaveLength(101);
			expect(list[100]).toBe("… 50 more");
			const value = (rows: unknown[]) =>
				field === "verification"
					? { verifier: "deterministic", checks: rows }
					: rows;
			// With the mark, without it, and one entry changed.
			await refused(u, turnRunId, card.id, { [field]: value(list) });
			await refused(u, turnRunId, card.id, {
				[field]: value(list.slice(0, 100)),
			});
			await refused(u, turnRunId, card.id, {
				[field]: value(list.slice(0, 2)),
			});
			expect(await stored(u, card.id)).toEqual(card);
		});
	}

	test("a 30,000-character criterion and check command: no cut text and no mark reaches them", async () => {
		const { u, turnRunId } = await acting();
		const command = `echo ${"a".repeat(30_000)}`;
		const card = await make(u, {
			criteria: [{ text: `Holds ${"c".repeat(30_000)}` }],
			verification: plan([command]),
		});
		const read = await readCard(u, turnRunId, card.id);
		await refused(u, turnRunId, card.id, { acceptance: read.acceptance });
		await refused(u, turnRunId, card.id, { verification: read.verification });
		const cut = JSON.parse(
			JSON.stringify(read.verification).replaceAll(BODY_MARK, ""),
		) as unknown;
		await refused(u, turnRunId, card.id, { verification: cut });
		const after = await stored(u, card.id);
		expect(after.verification).toEqual(plan([command]));
		expect(after.criteria).toEqual(card.criteria);
	});

	test("an entry shown cut short cannot be replaced or removed by its index either", async () => {
		const { u, turnRunId } = await acting();
		// A card each: the loop guard stops a third refusal on one.
		for (const edit of [
			{ checks_edit: { replace: [{ index: 0, item: check("true") }] } },
			{ checks_edit: { remove: [0] } },
			{ acceptance_edit: { replace: [{ index: 0, item: { text: "x" } }] } },
			{ acceptance_edit: { remove: [0] } },
		]) {
			const card = await make(u, {
				criteria: [{ text: `Holds ${"c".repeat(30_000)}` }],
				verification: plan([`echo ${"a".repeat(30_000)}`]),
			});
			await refused(u, turnRunId, card.id, edit);
			expect(await stored(u, card.id)).toEqual(card);
		}
	});

	test("150 dependencies and 150 owned paths cannot be replaced by the 100 shown", async () => {
		const { u, turnRunId } = await acting();
		const deps: string[] = [];
		for (let i = 0; i < 101; i++) deps.push((await make(u)).id);
		const card = await make(u, {
			dependsOn: deps,
			owns: numbered(101, "src/file").map((s) => s.replace(" ", "-")),
			status: "backlog",
		});
		const read = await readCard(u, turnRunId, card.id);
		await refused(u, turnRunId, card.id, {
			depends_on: read.depends_on.slice(0, 50),
		});
		await refused(u, turnRunId, card.id, { owns: read.owns.slice(0, 50) });
		expect(await stored(u, card.id)).toEqual(card);
		// Over a hundred real card writes, each under the board's lock: the limit
		// only ends a hung one.
	}, 30_000);

	test("one label or path longer than its cap keeps the whole list from being replaced", async () => {
		const { u, turnRunId } = await acting();
		const card = await make(u, {
			labels: ["l".repeat(300), "short"],
			owns: [`src/${"p".repeat(400)}`],
		});
		const read = await readCard(u, turnRunId, card.id);
		await refused(u, turnRunId, card.id, {
			labels: [read.labels[0]?.slice(0, 80), "short"],
		});
		await refused(u, turnRunId, card.id, { owns: ["src/other"] });
		expect(await stored(u, card.id)).toEqual(card);
	});
});

describe("the host's own mark is never saved", () => {
	for (const [name, patch] of [
		["in a title", { title: `Short${TITLE_MARK}` }],
		["in a body", { body: `Start ${BODY_MARK} end` }],
		["in a criterion", { acceptance: [{ text: `a${BODY_MARK}` }] }],
		["in a command", { verification: plan([`make test${BODY_MARK}`]) }],
		["as a label", { labels: ["ok", "… 50 more"] }],
		["as an owned path", { owns: ["… 3 more"] }],
		["in an appended body", { body_append: `more${BODY_MARK}` }],
		["in an added label", { labels_edit: { add: ["… 50 more"] } }],
	] as const) {
		test(`${name}, even on a card read whole`, async () => {
			const { u, turnRunId } = await acting();
			const card = await make(u, { body: "short" });
			const no = await refused(u, turnRunId, card.id, patch);
			expect(no?.message).toContain("never saved");
		});
	}

	test("nor in a new, split or merged card, or a status reason", async () => {
		const { u, turnRunId } = await acting();
		const a = await make(u, { title: "One" });
		const b = await make(u, { title: "Two" });
		const part = (title: string) => ({
			title,
			type: "implementation",
			size: "s",
		});
		const count = (await u.tasks.list()).length;
		for (const [tool, args] of [
			["create_tasks", { tasks: [part(`New${TITLE_MARK}`)] }],
			["create_tasks", { tasks: [{ ...part("New"), spec: `x${BODY_MARK}` }] }],
			[
				"split_task",
				{
					id: a.id,
					into: [part("P1"), { ...part("P2"), body: `y${BODY_MARK}` }],
					keep_original: "archive",
				},
			],
			["merge_tasks", { ids: [a.id, b.id], into: { title: `M${TITLE_MARK}` } }],
			["set_status", { id: a.id, to: "blocked", reason: `r${BODY_MARK}` }],
		] as const) {
			const out = await u.runtime.actions.act({
				turnRunId,
				tool,
				args: { rationale: "r", ...args },
			});
			expect([tool, out.rejection?.code]).toEqual([tool, "shortened_field"]);
		}
		expect(await u.tasks.list()).toHaveLength(count);
		expect(await stored(u, a.id)).toEqual(a);
	});

	test("a merge cannot replace what a source card showed shortened with the model's copy", async () => {
		const { u, turnRunId } = await acting();
		const a = await make(u, {
			body: long(30_000),
			criteria: numbered(150, "criterion").map((text) => ({ text })),
			verification: plan(numbered(150, "echo")),
			status: "backlog",
		});
		const b = await make(u, { title: "Two", status: "backlog" });
		for (const into of [
			{ title: "M", body: "what I read" },
			{ title: "M", acceptance: [{ text: "one" }] },
			{ title: "M", verification: plan(["true"]) },
		]) {
			await readCard(u, turnRunId, a.id);
			const out = await u.runtime.actions.act({
				turnRunId,
				tool: "merge_tasks",
				args: { rationale: "r", ids: [a.id, b.id], into },
			});
			expect(out.rejection?.code).toBe("shortened_field");
		}
		expect(await stored(u, a.id)).toEqual(a);
	});
});

describe("the wake digest cuts too, with a bare ellipsis", () => {
	test("a title or body written back as a cut copy ending in one is refused", async () => {
		const { u, turnRunId } = await acting();
		const title = `${"Move the importer ".repeat(8)}off the old queue`;
		const card = await make(u, { title, body: "one two three" });
		await refused(u, turnRunId, card.id, {
			title: `${title.slice(0, 100)}…`,
		});
		await refused(u, turnRunId, card.id, { body: "one two…" });
		expect(await stored(u, card.id)).toEqual(card);
	});

	test("an ellipsis of the writer's own, or one already stored, is words like any other", async () => {
		const { u, turnRunId } = await acting();
		const card = await make(u, { title: "Wait for it…", body: "b" });
		const read = await readCard(u, turnRunId, card.id);
		const out = await write(u, turnRunId, card.id, read.rev, {
			title: "Wait for it…",
			body: "Then something else…",
		});
		expect(out.status).toBe("applied");
		expect((await stored(u, card.id)).body).toBe("Then something else…");
	});
});

describe("safe edits are applied to what is stored", () => {
	test("appending to a shortened body keeps the stored bytes as its start", async () => {
		const { u, turnRunId } = await acting();
		const card = await make(u, { body: long(30_000) });
		const read = await readCard(u, turnRunId, card.id);
		const out = await write(u, turnRunId, card.id, read.rev, {
			body_append: "## Added\n\nOne more step.",
		});
		expect(out.status).toBe("applied");
		const after = await stored(u, card.id);
		expect(after.body.startsWith(card.body)).toBe(true);
		expect(after.body).toBe(`${card.body}\n\n## Added\n\nOne more step.`);
		const rest = (c: Card) => ({
			...c,
			body: "",
			contentRev: 0,
			updatedAt: 0,
			editedBy: null,
		});
		expect(rest(after)).toEqual(rest(card));
	});

	test("prepending keeps them as its end", async () => {
		const { u, turnRunId } = await acting();
		const card = await make(u, { body: long(30_000) });
		const read = await readCard(u, turnRunId, card.id);
		const out = await write(u, turnRunId, card.id, read.rev, {
			body_prepend: "Read this first.",
		});
		expect(out.status).toBe("applied");
		expect((await stored(u, card.id)).body).toBe(
			`Read this first.\n\n${card.body}`,
		);
	});

	test("add, remove and replace by index act on the stored list of 150", async () => {
		const { u, turnRunId } = await acting();
		const card = await make(u, {
			criteria: numbered(150, "criterion").map((text) => ({ text })),
			verification: plan(numbered(150, "echo")),
			labels: numbered(150, "label"),
		});
		const read = await readCard(u, turnRunId, card.id);
		const out = await write(u, turnRunId, card.id, read.rev, {
			acceptance_edit: {
				add: [{ text: "new criterion" }],
				remove: [1],
				replace: [{ index: 3, item: { text: "third, reworded", done: true } }],
			},
			checks_edit: {
				add: [check("echo new")],
				remove: [0, 99],
				replace: [{ index: 5, item: check("echo five") }],
			},
			labels_edit: {
				add: ["fresh"],
				remove: [2],
				replace: [{ index: 0, item: "renamed" }],
			},
		});
		expect(out.status).toBe("applied");
		const after = await stored(u, card.id);
		const criteria = card.criteria.map((c, i) =>
			i === 3 ? { ...c, text: "third, reworded", checked: true } : c,
		);
		criteria.splice(1, 1);
		expect(after.criteria.slice(0, -1)).toEqual(criteria);
		expect(after.criteria.at(-1)).toMatchObject({
			text: "new criterion",
			checked: false,
		});
		const runs = numbered(150, "echo");
		runs[5] = "echo five";
		expect(after.verification).toEqual(
			plan([...runs.filter((_, i) => i !== 0 && i !== 99), "echo new"]),
		);
		const labels = numbered(150, "label");
		labels[0] = "renamed";
		labels.splice(2, 1);
		expect(after.labels).toEqual([...labels, "fresh"]);
		expect([after.title, after.body]).toEqual([card.title, card.body]);
	});

	test("owns and depends_on take the same edits", async () => {
		const { u, turnRunId } = await acting();
		const one = await make(u);
		const two = await make(u);
		const card = await make(u, {
			dependsOn: [one.id],
			owns: ["src/a.ts", "src/b.ts"],
			status: "backlog",
		});
		const read = await readCard(u, turnRunId, card.id);
		const out = await write(u, turnRunId, card.id, read.rev, {
			owns_edit: { add: ["src/c.ts"], remove: [0] },
			depends_on_edit: { add: [two.id] },
		});
		expect(out.status).toBe("applied");
		const after = await stored(u, card.id);
		expect(after.owns).toEqual(["src/b.ts", "src/c.ts"]);
		expect(after.dependsOn).toEqual([one.id, two.id]);
	});

	test("an edit cannot name an entry that was not shown, or one twice, or sit beside a whole list", async () => {
		const { u, turnRunId } = await acting();
		const card = await make(u, { labels: numbered(150, "label") });
		await refused(u, turnRunId, card.id, { labels_edit: { remove: [100] } });
		await refused(u, turnRunId, card.id, {
			labels_edit: { replace: [{ index: 120, item: "x" }] },
		});
		const other = await make(u, { labels: ["a", "b"] });
		await refused(
			u,
			turnRunId,
			other.id,
			{ labels_edit: { remove: [2] } },
			"invalid_edit",
		);
		await refused(
			u,
			turnRunId,
			other.id,
			{ labels_edit: { remove: [0], replace: [{ index: 0, item: "x" }] } },
			"invalid_edit",
		);
		const third = await make(u, { labels: ["a"], body: "b" });
		await refused(
			u,
			turnRunId,
			third.id,
			{ labels: ["z"], labels_edit: { add: ["y"] } },
			"invalid_edit",
		);
		await refused(
			u,
			turnRunId,
			third.id,
			{ body: "z", body_append: "y" },
			"invalid_edit",
		);
	});

	test("a card read whole is still replaced whole, as before", async () => {
		const { u, turnRunId } = await acting();
		const card = await make(u, {
			body: "short",
			labels: ["a"],
			criteria: [{ text: "one" }],
		});
		const read = await readCard(u, turnRunId, card.id);
		expect(read.shortened).toBeUndefined();
		const out = await write(u, turnRunId, card.id, read.rev, {
			title: "A new name",
			body: "new body",
			labels: ["b"],
			acceptance: [{ text: "two" }],
		});
		expect(out.status).toBe("applied");
		expect(await stored(u, card.id)).toMatchObject({
			title: "A new name",
			body: "new body",
			labels: ["b"],
		});
	});

	test("a board summary says which fields it shortened too", async () => {
		const { u, turnRunId } = await acting();
		await make(u, { labels: numbered(150, "label") });
		for (const tool of ["board", "frontier"]) {
			const out = (await u.runtime.reads.read(tool, {}, { turnRunId })) as {
				tasks: Read[];
			};
			expect(out.tasks[0]?.shortened).toEqual([
				expect.objectContaining({ field: "labels", stored: 150, shown: 100 }),
			]);
		}
	});
});

describe("what changes between the read and the write", () => {
	test("a turn that never read the card still cannot replace a long field", async () => {
		const { u, turnRunId } = await acting();
		const card = await make(u, { body: long(30_000) });
		const before = await fileOf(u, card.id);
		const out = await write(u, turnRunId, card.id, card.contentRev, {
			body: "from memory",
		});
		expect(out.rejection?.code).toBe("shortened_field");
		expect(await fileOf(u, card.id)).toBe(before);
	});

	test("the owner's edit after the read makes a safe edit stale, and the owner's words stay", async () => {
		const { u, turnRunId } = await acting();
		const card = await make(u, { body: long(30_000) });
		const read = await readCard(u, turnRunId, card.id);
		await u.tasks.edit(card.id, { body: `${card.body}\nowner's line` });
		const out = await write(u, turnRunId, card.id, read.rev, {
			body_append: "mine",
		});
		expect(out.rejection?.code).toBe("stale_rev");
		expect((await stored(u, card.id)).body).toBe(`${card.body}\nowner's line`);
	});

	test("a field shown shortened is not replaced even if a file edit shortened it without moving the rev", async () => {
		const { u, turnRunId } = await acting();
		const card = await make(u, { body: long(30_000) });
		const read = await readCard(u, turnRunId, card.id);
		const path = u.tasks.store.get(card.id)?.path ?? "";
		const file = await readFile(path, "utf8");
		await writeFile(path, file.replace(card.body, "The owner cut it down."));
		await u.tasks.refresh();
		const now = await stored(u, card.id);
		expect(now.body.trim()).toBe("The owner cut it down.");
		const out = await write(u, turnRunId, card.id, now.contentRev, {
			body: read.body.slice(0, 100),
		});
		expect(out.status).toBe("rejected");
		expect((await stored(u, card.id)).body).toBe(now.body);
	});

	test("an edit by index is refused when the list it read is not the list stored", async () => {
		const { u, turnRunId } = await acting();
		const card = await make(u, { labels: ["a", "b", "c"] });
		await readCard(u, turnRunId, card.id);
		await u.tasks.edit(card.id, { labels: ["z", "a", "b", "c"] });
		const now = await stored(u, card.id);
		// Even with the new rev in hand: the indexes are the old list's.
		const out = await write(u, turnRunId, card.id, now.contentRev, {
			labels_edit: { remove: [0] },
		});
		expect(out.rejection?.code).toBe("list_changed");
		expect((await stored(u, card.id)).labels).toEqual(["z", "a", "b", "c"]);
	});

	test("two appends on one read: the second is stale and the first is there once", async () => {
		const { u, turnRunId } = await acting();
		const card = await make(u, { body: long(30_000) });
		const read = await readCard(u, turnRunId, card.id);
		const [one, two] = await Promise.all([
			write(u, turnRunId, card.id, read.rev, { body_append: "first" }),
			write(u, turnRunId, card.id, read.rev, { body_append: "second" }),
		]);
		expect(
			[one.status, two.status].filter((s) => s === "applied"),
		).toHaveLength(1);
		const body = (await stored(u, card.id)).body;
		expect(body.startsWith(`${card.body}\n\n`)).toBe(true);
		expect(["first", "second"]).toContain(body.slice(card.body.length + 2));
	});
});
