/**
 * The second look right before the lane deletes a lent folder, and right before
 * it moves a bad entry aside. Each guards against acting somewhere else than the
 * first look saw, so it is tried in a box that holds nothing real
 * (support/hostile-box.ts): with the look gone, this is all that could be lost.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { noHostileBox, runInHostileBox } from "./support/hostile-box.ts";
import { liveGate } from "./support/live-gate.ts";

const FIXTURES = resolve(import.meta.dir, "../../../.work/live-sandbox");
const PROBE = resolve(import.meta.dir, "support/box-codex-recheck.ts");
const skip = liveGate("codex-recheck", noHostileBox());

describe.skipIf(skip !== null)("the second look before the lane acts", () => {
	const rows = new Map<string, Record<string, unknown>>();
	let scratch = "";
	let printed = "";
	beforeAll(async () => {
		mkdirSync(FIXTURES, { recursive: true });
		scratch = realpathSync(mkdtempSync(join(FIXTURES, "recheck-")));
		const run = await runInHostileBox(scratch, PROBE, 60_000);
		printed = `exit ${run.code}\n${run.stdout.slice(-3000)}\n${run.stderr.slice(-3000)}`;
		for (const line of run.stdout.split("\n")) {
			if (!line.startsWith("CASE ")) continue;
			const row = JSON.parse(line.slice(5));
			rows.set(row.name, row);
		}
	}, 90_000);
	afterAll(() => rmSync(scratch, { recursive: true, force: true }));

	const row = (name: string) => {
		const found = rows.get(name);
		if (!found) throw new Error(`no result for ${name}: ${printed}`);
		return found;
	};

	test.each([
		[
			"a lent dir reached through a link",
			["keep-me.txt", "root"],
			["their-file.txt"],
		],
		["a folder that is no lent dir", ["keep-me.txt", "work"], ["keep-me.txt"]],
	] as const)("before a lent folder is deleted, %s: nothing of it goes", (name, theirs, theirRoot) => {
		expect(row(name)).toMatchObject({
			theirs: [...theirs],
			theirRoot: [...theirRoot],
		});
	});

	// An owner's own link at the folder of records is followed. One that comes
	// while a call runs is not: nothing is removed or made past it.
	test.each([
		["the notice", { "codex.notice.json": "theirs\n" }],
		["the list of who waits", { "codex.waiting.json": "theirs\n" }],
		["the folder of records, before the lock", {}],
	])("a link swapped in at the folder of records, for %s: nothing past it is removed or made", (name, decoy) => {
		expect(row(name)).toMatchObject({ swapped: 1, kept: true });
		expect(row(name).decoy).toEqual(decoy);
	});

	test("nor is another home's claim removed for a claim given up", () => {
		expect(row("an unused claim")).toMatchObject({
			swapped: 1,
			kept: true,
			decoy: { same: true, files: ["codex.checkout.json"] },
		});
	});

	test("a call refused over the list of who waits has written no holder down", () => {
		const found = row("the list of who waits");
		expect(found.said).toContain("a link stands on the way");
		expect(found).toMatchObject({ recordWritten: false });
	});

	// Past the new link lies another home with a record of its own. The link is
	// what is wrong: a way out that deletes "the record" would go into it.
	test.each([
		"reopen",
		"moved",
	])("a folder above the home swapped for a link as the login comes back (%s): the link is blamed, and nothing says to delete", (moment) => {
		const found = row(`a folder above the home, ${moment}`);
		expect(found).toMatchObject({ swapped: 1, decoySame: true, login: 1 });
		const said = JSON.stringify(found.said);
		expect(said).toContain("a link stands on the way");
		expect(said).toMatch(/the link \S+\/parent-\w+\/real is,/);
		expect(said).not.toContain("cannot read its record");
		expect(said).not.toContain("delete ");
	});

	test("before a bad entry is moved aside, a link swapped in where it goes: it stays, and is set aside in the real folder later", () => {
		const found = row(
			"the folder a bad entry goes into, swapped before the move",
		);
		// The swap happened between the two looks: without it nothing is shown.
		expect(found).toMatchObject({
			swapped: 1,
			elsewhere: [],
			stayed: true,
			later: ["auth.json"],
			recordThere: false,
		});
		expect(JSON.stringify(found.said)).toContain("a link stands on the way");
	});
});
