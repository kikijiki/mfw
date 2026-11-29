import { afterEach, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { type BrainUnit, brainUnit } from "./support/brain-unit.ts";

/**
 * What a write tool answers is what happened: a field it cannot write is
 * refused, not reported applied; an edit of a list cannot grow it past the
 * list's limit; and a card whose own words hold one of the host's clip marks
 * can still be rewritten.
 */

let unit: BrainUnit | undefined;
afterEach(async () => {
	await unit?.cleanup();
	unit = undefined;
});

const MARK = "… [clipped]";
const TITLE_MARK = "… [title clipped]";

const numbered = (n: number, word: string) =>
	Array.from({ length: n }, (_, i) => `${word}-${String(i).padStart(3, "0")}`);
const check = (run: string) => ({ run, expect_exit: 0 });
const plan = (runs: string[]) => ({
	verifier: "deterministic" as const,
	checks: runs.map(check),
});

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

async function stored(u: BrainUnit, id: string) {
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
			status: "backlog",
			...input,
		},
		{ by: "owner" },
	);
	return stored(u, made.id);
}

/** Read the card, then write the patch at the rev that was read. */
async function write(
	u: BrainUnit,
	turnRunId: string,
	id: string,
	patch: Record<string, unknown>,
) {
	const read = (await u.runtime.reads.read(
		"task",
		{ id },
		{ turnRunId },
	)) as unknown as { rev: number };
	return u.runtime.actions.act({
		turnRunId,
		tool: "update_task",
		args: { rationale: "tidying", id, baseRev: read.rev, patch },
	});
}

async function refused(
	u: BrainUnit,
	turnRunId: string,
	id: string,
	patch: Record<string, unknown>,
	code: string,
) {
	const before = await fileOf(u, id);
	const out = await write(u, turnRunId, id, patch);
	expect([out.status, out.rejection?.code]).toEqual(["rejected", code]);
	expect(await fileOf(u, id)).toBe(before);
	return out.rejection;
}

async function applied(
	u: BrainUnit,
	turnRunId: string,
	id: string,
	patch: Record<string, unknown>,
) {
	const out = await write(u, turnRunId, id, patch);
	expect([out.status, out.rejection]).toEqual(["applied", undefined]);
	return stored(u, id);
}

describe("update_task and spec", () => {
	test("spec is refused with a plain reason, and nothing in the call is written", async () => {
		const { u, turnRunId } = await acting();
		const card = await make(u, { body: "b" });
		await u.tasks.setSpec(card.id, "The agreed spec.");
		const no = await refused(
			u,
			turnRunId,
			card.id,
			{ spec: "A new spec.", body_append: "more" },
			"spec_unsupported",
		);
		expect(no?.message).toBe(
			"patch.spec: update_task cannot change a card's spec. Nothing was changed.",
		);
		expect(no?.fix?.text).toContain("body_append");
		expect((await u.tasks.getSpec(card.id))?.body.trim()).toBe(
			"The agreed spec.",
		);
	});

	test("on a card with no spec, none appears", async () => {
		const { u, turnRunId } = await acting();
		const card = await make(u);
		await refused(
			u,
			turnRunId,
			card.id,
			{ spec: "A spec." },
			"spec_unsupported",
		);
		expect((await u.tasks.getSpec(card.id))?.exists).toBe(false);
	});
});

describe("an edit cannot grow a list past its limit", () => {
	const cases = [
		{
			name: "owned paths",
			limit: 50,
			key: "owns_edit",
			card: (n: number) => ({ owns: numbered(n, "src/file") }),
			item: "src/extra",
		},
		{
			name: "labels",
			limit: 100,
			key: "labels_edit",
			card: (n: number) => ({ labels: numbered(n, "label") }),
			item: "extra",
		},
		{
			name: "acceptance criteria",
			limit: 100,
			key: "acceptance_edit",
			card: (n: number) => ({
				criteria: numbered(n, "criterion").map((text) => ({ text })),
			}),
			item: { text: "extra" },
		},
		{
			name: "checks",
			limit: 100,
			key: "checks_edit",
			card: (n: number) => ({ verification: plan(numbered(n, "echo")) }),
			item: check("echo extra"),
		},
	];

	for (const c of cases) {
		const input: (
			n: number,
		) => Partial<Parameters<BrainUnit["tasks"]["create"]>[0]> = c.card;
		test(`${c.name}: up to ${c.limit}, not past it`, async () => {
			const { u, turnRunId } = await acting();
			const under = await make(u, input(c.limit - 1));
			// A check or a criterion is the owner's to approve, so only the size is looked at there.
			const filled = await write(u, turnRunId, under.id, {
				[c.key]: { add: [c.item] },
			});
			expect(filled.rejection).toBeUndefined();
			for (const size of [c.limit, 150]) {
				const full = await make(u, input(size));
				const no = await refused(
					u,
					turnRunId,
					full.id,
					{ [c.key]: { add: [c.item] } },
					"list_full",
				);
				expect(no?.message).toContain(`${size + 1} entries`);
				expect(no?.message).toContain(`at most ${c.limit}`);
			}
		});
	}

	test("dependencies: the 51st is refused", async () => {
		const { u, turnRunId } = await acting();
		const ids: string[] = [];
		for (let i = 0; i < 51; i++) ids.push((await make(u)).id);
		const card = await make(u, { dependsOn: ids.slice(0, 50) });
		await refused(
			u,
			turnRunId,
			card.id,
			{ depends_on_edit: { add: [ids[50]] } },
			"list_full",
		);
	});

	test("a list already over its limit can still be edited without growing", async () => {
		const { u, turnRunId } = await acting();
		const card = await make(u, { labels: numbered(150, "label") });
		const swapped = await applied(u, turnRunId, card.id, {
			labels_edit: { remove: [0], add: ["fresh"] },
		});
		expect(swapped.labels).toHaveLength(150);
		const smaller = await applied(u, turnRunId, card.id, {
			labels_edit: { remove: [0] },
		});
		expect(smaller.labels).toHaveLength(149);
	});
});

describe("a card whose own words hold a clip mark", () => {
	const words = `The reader ends a cut text with '${MARK}'.`;

	test("its short body can be rewritten with the sentence kept", async () => {
		const { u, turnRunId } = await acting();
		const card = await make(u, { body: words });
		const after = await applied(u, turnRunId, card.id, {
			body: `# Notes\n\n${words}\nMore.`,
		});
		expect(after.body).toBe(`# Notes\n\n${words}\nMore.`);
	});

	test("so can a title, a label, a criterion and a replaced entry", async () => {
		const { u, turnRunId } = await acting();
		const card = await make(u, {
			title: `Explain ${TITLE_MARK}`,
			labels: ["… 50 more", "docs"],
			criteria: [{ text: words }],
		});
		const after = await applied(u, turnRunId, card.id, {
			title: `Document ${TITLE_MARK}`,
			labels: ["… 50 more", "writing"],
		});
		expect(after.title).toBe(`Document ${TITLE_MARK}`);
		expect(after.labels).toEqual(["… 50 more", "writing"]);
		const reworded = await write(u, turnRunId, card.id, {
			acceptance_edit: {
				replace: [{ index: 0, item: { text: `Still: ${words}` } }],
			},
		});
		expect(reworded.rejection).toBeUndefined();
	});

	test("no mark can be added: not a second one, not by append, not in another field", async () => {
		const { u, turnRunId } = await acting();
		// A card each: the loop guard stops a third refusal on one.
		for (const patch of [
			{ body: `${words} And ${MARK}` },
			{ body_append: `also ${MARK}` },
			{ title: `Short${TITLE_MARK}` },
			{ labels: ["… 50 more"] },
			{ labels_edit: { add: ["… 50 more"] } },
		]) {
			const card = await make(u, { body: words, labels: ["a"] });
			await refused(u, turnRunId, card.id, patch, "shortened_field");
		}
	});

	test("a body long enough to be shown shortened stays unreplaceable", async () => {
		const { u, turnRunId } = await acting();
		const card = await make(u, { body: `${words}\n${"x".repeat(30_000)}` });
		await refused(u, turnRunId, card.id, { body: words }, "shortened_field");
	});
});
