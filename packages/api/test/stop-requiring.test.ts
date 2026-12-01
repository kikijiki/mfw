import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gitOk } from "@mfw/daemon/git";
import { engineKv } from "@mfw/db/schema";
import { eq } from "drizzle-orm";
import { mutateConfig } from "../../daemon/src/config.ts";
import { R, type RedHarness, redHarness } from "./red-harness.ts";
import type { RepairHarness } from "./repair-task-harness.ts";

/**
 * "Stop requiring this check": the owner's one action on the red branch's note.
 * It ends the requirement in every place that has the check, says which those
 * are, changes no other check, and what gets the check afterwards has to pass
 * it. Real services and bwrap.
 */

let h: RepairHarness;
afterEach(async () => {
	await h?.f.cleanup();
});

/** Another check that holds, and the same command expecting another exit. */
const KEEP = "test -f README.md";
const check = (run: string, expect_exit = 0) => ({ run, expect_exit });
const plan = (...checks: { run: string; expect_exit: number }[]) => ({
	verifier: "deterministic" as const,
	checks,
});

interface View {
	key: string;
	lines: { kind: string; value: string; exit?: number }[];
	places: {
		project: boolean;
		tasks: { id: string; status: string }[];
		unreadable: string[];
		definitions: { id: string; title: string | null; listed: boolean }[];
	} | null;
	earlier: { taskId: string; detail: string } | null;
	others: number;
}

/** The one thing the branch is red for, as the note's action names it. */
async function onlyItem(red: RedHarness) {
	const [item, ...more] = await red.maintenance().redItems();
	expect(more).toEqual([]);
	return item?.key as string;
}

const preview = (key: string) =>
	h.f.query("tasks.stopRequiringPreview", { key }) as Promise<View>;
const stop = (key: string) =>
	h.f.ok("tasks.stopRequiring", { key }) as Promise<View>;

const judged = (id: string) => h.judgedBy(id);

const followUp = async (of: string, title: string) =>
	(
		await h.f.svc.tasks.create(
			{ title, status: "ready", discoveredFrom: of },
			{ by: "lead" },
		)
	).id;

const define = async (
	kind: "lifetime" | "triggers",
	id: string,
	runs: string[],
) => {
	const dir = join(h.f.root, ".mfw", kind);
	await mkdir(dir, { recursive: true });
	const checks = runs.length
		? `verification:\n  verifier: deterministic\n  checks:\n${runs.map((r) => `    - run: '${r}'\n      expect_exit: 0\n`).join("")}`
		: "";
	const head =
		kind === "lifetime"
			? `title: Nightly upkeep\ntrigger:\n  schedule: "0 3 * * *"\n`
			: `title: Hourly upkeep\ncron: "0 * * * *"\naction: create_task\n`;
	await writeFile(
		join(dir, `${id}.md`),
		`---\n${head}${checks}---\nTidy up.\n`,
	);
};

/** A task as a definition's own firing makes one. */
const made = async (
	definitionKind: "lifetime" | "trigger",
	id: string,
	runs: string[],
) =>
	(
		await h.f.svc.tasks.create({
			title: `made from ${id}`,
			status: "ready",
			source: "lifetime",
			lifetimeDefId: id,
			...(definitionKind === "trigger" ? { definitionKind } : {}),
			verification: runs.length
				? plan(...runs.map((r) => check(r)))
				: (null as never),
		})
	).id;

const cardPath = (id: string) => h.f.svc.tasks.store.get(id)?.path as string;

/** A card with a merge conflict in it: its file, and what puts it right. */
async function conflict(id: string) {
	const path = cardPath(id);
	const whole = await readFile(path, "utf8");
	await writeFile(
		path,
		`<<<<<<< ours\n${whole}\n=======\n${whole}\n>>>>>>> theirs\n`,
	);
	await h.f.svc.tasks.refresh();
	expect(h.f.svc.tasks.unreadableCards().map((c) => c.id)).toContain(id);
	return {
		path,
		mend: async () => {
			await writeFile(path, whole);
			await h.f.svc.tasks.refresh();
		},
	};
}

describe("one action ends the requirement everywhere", () => {
	test("tasks in any column, the project's copy, definitions and a card that cannot be read; the list and the count say so", async () => {
		const red = await redHarness({ holders: 3 });
		h = red.h;
		const [landed, archived, kept] = red.holders as [string, string, string];
		const follow = await followUp(landed, "a follow-up");
		await h.ownerSets(kept, plan(check(R), check(KEEP), check(R, 1)));
		await h.f.svc.tasks.move(archived, "archived", "human");
		const broken = await followUp(landed, "a follow-up in conflict");
		const conflicted = await conflict(broken);
		await h.ownerSaves(KEEP, R);
		await define("lifetime", "nightly", [R]);
		await define("triggers", "hourly", [R]);
		await red.sweep();

		const key = await onlyItem(red);
		const shown = await preview(key);
		expect(shown.lines).toEqual([{ kind: "run", value: R, exit: 0 }]);
		expect(shown.places).toMatchObject({
			project: true,
			tasks: [landed, archived, kept, follow].map((id) => ({ id })),
			unreadable: [{ id: broken }],
			definitions: [
				{ id: "recurring:lifetime:nightly", listed: true },
				{ id: "recurring:trigger:hourly", listed: true },
			],
		});
		const unwritten = () =>
			Promise.all(
				[
					join(h.f.root, ".mfw", "lifetime", "nightly.md"),
					join(h.f.root, ".mfw", "triggers", "hourly.md"),
					conflicted.path,
				].map((p) => readFile(p, "utf8")),
			);
		const files = await unwritten();

		expect(await stop(key)).toEqual(shown);
		// At once: no sweep ran.
		expect(await red.isRed()).toBe(false);
		expect(await red.redFor()).toEqual([]);
		// What cannot be read, and what mfw does not edit, is not written.
		expect(await unwritten()).toEqual(files);

		for (const id of [landed, follow])
			expect(await judged(id)).not.toContain(R);
		// No other check is weakened: another command, and another exit.
		const left = (await h.f.svc.mergeQueue.startingChecks(kept))?.started.plan
			?.checks;
		expect(left).toEqual([
			expect.objectContaining({ run: KEEP }),
			expect.objectContaining({ run: R, expect_exit: 1 }),
		]);
		expect(
			(await h.f.svc.tasks.savedProjectChecks()).mergeChecks?.checks,
		).toEqual([expect.objectContaining({ run: KEEP })]);
		expect(
			JSON.stringify(await h.f.svc.mergeQueue.projectBaseline()),
		).not.toContain("flag.txt");
		expect((await h.f.svc.mergeQueue.projectChecks()).state).toBe("accepted");

		// What is made from those places does not get it back.
		const later = await followUp(follow, "a later follow-up");
		for (const id of [
			later,
			await made("lifetime", "nightly", [R]),
			await made("trigger", "hourly", [R]),
		])
			expect(await judged(id)).not.toContain(R);
		await conflicted.mend();
		expect(await judged(broken)).not.toContain(R);
		for (let i = 0; i < 2; i++) expect((await red.sweep()).mainRed).toBe(false);
		expect(await red.offers("ordinary work", "after.txt")).toBe(true);
	}, 300_000);

	test("an approval still waiting is no longer held to it, so what was approved lands", async () => {
		const red = await redHarness({ holders: 1 });
		h = red.h;
		const run = await h.f.seedReview("waiting for me", { file: "wait.txt" });
		await h.ownerSets(run.taskId, h.plan(R));
		await h.f.approve(run.taskId);
		await h.drainAll();
		expect(await h.f.onMain(run.tip)).toBe(false);
		await stop(await onlyItem(red));
		await h.drainAll();
		expect(await h.f.onMain(run.tip)).toBe(true);
	}, 240_000);

	test("it accepts nothing: a project whose checks were never accepted stays so", async () => {
		const red = await redHarness({ project: true });
		h = red.h;
		await h.f.svc.handle.withTx((tx) =>
			tx.delete(engineKv).where(eq(engineKv.key, "checks_baseline:project")),
		);
		await stop(await onlyItem(red));
		expect(await red.isRed()).toBe(false);
		expect((await h.f.svc.mergeQueue.projectChecks()).state).toBe("never");
	}, 240_000);

	test("saved checks changed outside the settings: the accepted copy loses it too, and nothing else is accepted", async () => {
		const red = await redHarness({ project: true });
		h = red.h;
		await mutateConfig(h.f.home, (config) => {
			const entry = config.projects.find((p) => p.name === "demo");
			entry?.mergeChecks?.checks.push({ run: "test -d .", expect_exit: 0 });
		});
		await red.sweep();
		await stop(await onlyItem(red));
		const accepted = JSON.stringify(await h.f.svc.mergeQueue.projectBaseline());
		expect(accepted).not.toContain("flag.txt");
		expect(accepted).not.toContain("test -d .");
		expect((await h.f.svc.mergeQueue.projectChecks()).state).toBe("changed");
		// What is accepted runs beside what is saved: neither holds it now.
		expect(await red.offers("ordinary work", "after.txt")).toBe(true);
	}, 240_000);

	test("a holder that cannot be read loses it from what the host keeps of it", async () => {
		const red = await redHarness({ holders: 1 });
		h = red.h;
		const holder = red.holders[0] as string;
		const floor = async () =>
			JSON.stringify((await h.f.svc.mergeQueue.taskBaseline(holder)).required);
		expect(await floor()).toContain("flag.txt");
		const conflicted = await conflict(holder);
		await stop(await onlyItem(red));
		expect(await floor()).not.toContain("flag.txt");
		await conflicted.mend();
		expect(await judged(holder)).not.toContain(R);
	}, 240_000);

	test("the settings' list never offers the project's own check as a task's", async () => {
		const red = await redHarness({ project: true });
		h = red.h;
		// A task that writes the same command as its own does not make it one.
		await h.ownerTask("writes it too", h.plan(R));
		await red.sweep();
		const listed = await h.holders();
		expect(listed.flatMap((x) => x.checks.flatMap((c) => c.lines))).toEqual([]);
	}, 240_000);

	test("only the owner can, and only for what the branch is red for", async () => {
		const red = await redHarness({ holders: 1 });
		h = red.h;
		const key = await onlyItem(red);
		h.f.as({
			kind: "token",
			id: "token:t1",
			tokenId: "t1",
			name: "ci",
			scopes: ["read", "tasks:write"],
			project: null,
		} as never);
		const refused = await h.f.api("tasks.stopRequiring", { key });
		expect(refused.status).toBe(403);
		await expect(preview(key)).rejects.toThrow("403");
		h.f.as({ kind: "owner", id: "o1", sessionId: "s1" } as never);
		expect(await red.isRed()).toBe(true);
		const other = await h.f.api("tasks.stopRequiring", {
			key: "0".repeat(32),
		});
		expect(other.status).toBe(409);
		expect(await red.isRed()).toBe(true);
	}, 240_000);

	test("stopped while a sweep is running it, the sweep puts nothing back", async () => {
		const red = await redHarness({ holders: 1, files: { "other.txt": "x\n" } });
		h = red.h;
		const OTHER = "test -f other.txt";
		const second = await h.ownerTask("holds the other", h.plan(OTHER));
		await h.f.commitOnMain("flag.txt", "");
		await red.sweep();
		expect((await h.land(second, "second.txt")).landed).toBe(true);
		await h.f.commitOnMain("flag.txt", "x\n");
		await red.sweep();
		const key = await onlyItem(red);
		await gitOk(["rm", "-q", "other.txt"], h.f.root);
		await gitOk(["commit", "-q", "-m", "owner: drop other"], h.f.root);
		// The second opinion on the newly failing check is asked mid-pass.
		(
			red.maintenance() as unknown as { deps: Record<string, unknown> }
		).deps.diagnose = {
			enabled: true,
			diagnose: async () => {
				await stop(key);
				return { status: "ok", verdict: "regression" };
			},
		};
		const swept = await red.sweep();
		expect([swept.mainRed, await red.redFor()]).toEqual([true, [OTHER]]);
	}, 240_000);

	test("stopping one of two leaves the branch red for the other, at once", async () => {
		const red = await redHarness({ holders: 1, files: { "other.txt": "x\n" } });
		h = red.h;
		const OTHER = "test -f other.txt";
		const second = await h.ownerTask("holds the other", h.plan(OTHER));
		await h.f.commitOnMain("flag.txt", "");
		await red.sweep();
		expect((await h.land(second, "second.txt")).landed).toBe(true);
		await h.f.commitOnMain("flag.txt", "x\n");
		await gitOk(["rm", "-q", "other.txt"], h.f.root);
		await gitOk(["commit", "-q", "-m", "owner: drop other"], h.f.root);
		await red.sweep();
		const items = await red.maintenance().redItems();
		const first = items.find(
			(i) => i.check && "run" in i.check && i.check.run === R,
		);
		expect(items).toHaveLength(2);
		const shown = await stop(first?.key as string);
		expect(shown.others).toBe(1);
		// With no sweep since.
		expect([await red.isRed(), await red.redFor()]).toEqual([true, [OTHER]]);
		expect(await red.offers("ordinary work", "after.txt")).toBe(false);
	}, 240_000);

	test("a row of an earlier version that names no check is stopped the same way", async () => {
		const red = await redHarness({ holders: 1 });
		h = red.h;
		await stop(await onlyItem(red));
		await h.f.svc.handle.withTx(async (tx) => {
			for (const [k, value] of [
				[
					"sweep_regressions",
					{ "MFW-90": { since: 1, attempts: 1, detail: "run: make gone" } },
				],
				["main_red", { red: true, since: 1 }],
			] as const)
				await tx
					.insert(engineKv)
					.values({ key: k, value, updatedAt: new Date() })
					.onConflictDoUpdate({
						target: engineKv.key,
						set: { value, updatedAt: new Date() },
					});
		});
		await red.sweep();
		expect(await red.isRed()).toBe(true);
		const shown = await preview("earlier:MFW-90");
		expect(shown).toMatchObject({
			lines: [],
			places: null,
			earlier: { taskId: "MFW-90", detail: "run: make gone" },
		});
		await stop("earlier:MFW-90");
		expect(await red.isRed()).toBe(false);
		expect((await red.sweep()).mainRed).toBe(false);
	}, 240_000);
});

describe("what gets the check after the owner stopped it", () => {
	async function stopped() {
		const red = await redHarness({ holders: 1 });
		h = red.h;
		await stop(await onlyItem(red));
		return red;
	}

	test("the lead cannot add it back, to a new task or an old one", async () => {
		const red = await stopped();
		const holder = red.holders[0] as string;
		const tasks = (await h.f.svc.tasks.list()).length;
		const created = await h.lead("create_tasks", {
			tasks: [{ ...h.spec("brings it back"), verification: h.plan(R) }],
		});
		const edited = await h.lead("update_task", {
			id: holder,
			baseRev: (await h.f.svc.tasks.get(holder))?.contentRev,
			patch: { verification: h.plan(R) },
		});
		for (const out of [created, edited]) {
			expect(out.status).not.toBe("applied");
			expect(JSON.stringify(out)).toContain("only the owner can require it");
		}
		expect((await h.f.svc.tasks.list()).length).toBe(tasks);
		expect(await judged(holder)).not.toContain(R);
	}, 240_000);

	test("an expansion's proposal goes without it", async () => {
		await stopped();
		const draft = await h.f.svc.tasks.captureQuick("do a thing");
		await h.f.svc.tasks.applyDraftExpansion(draft.id, {
			title: "do a thing",
			body: "all of it",
			verification: plan(check(R), check(KEEP)),
		} as never);
		expect((await h.f.svc.tasks.get(draft.id))?.verification?.checks).toEqual([
			expect.objectContaining({ run: KEEP }),
		]);
	}, 240_000);

	test("an edit of the owner's alone makes it ordinary again too", async () => {
		const red = await stopped();
		await h.ownerSets(red.holders[0] as string, h.plan(R));
		const created = await h.lead("create_tasks", {
			tasks: [{ ...h.spec("uses it"), verification: h.plan(R) }],
		});
		expect(created.status).toBe("applied");
	}, 240_000);

	test("the owner writing it requires it there again, and from then on it is an ordinary check", async () => {
		const red = await stopped();
		const holder = red.holders[0] as string;
		const fresh = await h.ownerTask("the owner wants it again", h.plan(R));
		expect(await judged(fresh)).toContain(R);
		expect(await judged(holder)).not.toContain(R);
		await h.ownerSets(holder, h.plan(R));
		expect(await judged(holder)).toContain(R);
		// Required again it is a new check: that it passed before the owner
		// stopped it makes its failing now no regression.
		expect((await red.sweep()).mainRed).toBe(false);
		// The lead's writing of it is no longer refused.
		const created = await h.lead("create_tasks", {
			tasks: [{ ...h.spec("uses it"), verification: h.plan(R) }],
		});
		expect(created.status).toBe("applied");
	}, 240_000);

	test("a definition written after the decision is held to it", async () => {
		await stopped();
		await define("lifetime", "nightly", [R]);
		expect(await judged(await made("lifetime", "nightly", [R]))).toContain(R);
	}, 240_000);

	test("a restart keeps the decision", async () => {
		const red = await redHarness({ holders: 1 });
		h = red.h;
		const holder = red.holders[0] as string;
		const broken = await followUp(holder, "a follow-up in conflict");
		const { mend } = await conflict(broken);
		await stop(await onlyItem(red));
		await h.f.restart();
		red.quiet();
		await mend();
		expect(await judged(broken)).not.toContain(R);
		const created = await h.lead("create_tasks", {
			tasks: [{ ...h.spec("brings it back"), verification: h.plan(R) }],
		});
		expect(created.status).not.toBe("applied");
		expect((await red.sweep()).mainRed).toBe(false);
	}, 240_000);

	test("a listing a definition had then stays left out while it is the same, and counts once dropped and listed again", async () => {
		const red = await redHarness({ holders: 1 });
		h = red.h;
		await define("lifetime", "nightly", [R]);
		await stop(await onlyItem(red));
		const path = join(h.f.root, ".mfw", "lifetime", "nightly.md");
		const listing = await readFile(path, "utf8");
		// Reading it while its file differs forgets nothing.
		await writeFile(path, listing.replace("flag.txt", "other.txt"));
		await h.f.svc.inbox.list();
		await h.holders();
		await h.f.svc.tasks.carriedChecks();
		await writeFile(path, listing);
		expect(await judged(await made("lifetime", "nightly", [R]))).not.toContain(
			R,
		);
		await define("lifetime", "nightly", []);
		await made("lifetime", "nightly", []);
		await define("lifetime", "nightly", [R]);
		expect(await judged(await made("lifetime", "nightly", [R]))).toContain(R);
	}, 240_000);

	test("a definition that only handed the check on is held to it once its file lists it", async () => {
		const red = await redHarness({ holders: 1 });
		h = red.h;
		// It lists nothing; its next task takes the check from its last one.
		await define("lifetime", "nightly", []);
		const last = await made("lifetime", "nightly", []);
		await h.ownerSets(last, h.plan(R));
		const carries = async () =>
			(await h.f.svc.tasks.carriedChecks()).carriers
				.find((c) => c.id === "recurring:lifetime:nightly")
				?.checks.some((c) => "run" in c && c.run === R) === true;
		expect(await carries()).toBe(true);
		await stop(await onlyItem(red));
		expect(await carries()).toBe(false);
		// The file lists it now, which it did not then: it counts, at the next
		// reading, before any task is made.
		await define("lifetime", "nightly", [R]);
		expect(await carries()).toBe(true);
	}, 240_000);

	test("a lifetime definition and a trigger with one id are two places", async () => {
		const red = await redHarness({ holders: 1 });
		h = red.h;
		await define("lifetime", "upkeep", [R]);
		const listed = await h.holders();
		const lifetime = listed.find((x) => x.id === "recurring:lifetime:upkeep");
		const entry = lifetime?.checks.find((c) =>
			c.lines.some((l) => l.value === R),
		);
		await h.f.ok("tasks.retireCheck", {
			id: "recurring:lifetime:upkeep",
			key: entry?.key,
		});
		await define("triggers", "upkeep", [R]);
		expect(await judged(await made("trigger", "upkeep", [R]))).toContain(R);
		expect(await judged(await made("lifetime", "upkeep", [R]))).not.toContain(
			R,
		);
	}, 240_000);

	test("listed again by a hand edit, it is required there, and a red branch for it says the owner had stopped it", async () => {
		const red = await stopped();
		const holder = red.holders[0] as string;
		const path = cardPath(holder);
		const card = await readFile(path, "utf8");
		const block = `verification:\n  verifier: deterministic\n  checks:\n    - run: '${R}'\n      expect_exit: 0`;
		await writeFile(
			path,
			/^verification:/m.test(card)
				? card.replace(/^verification:.*$/m, block)
				: card.replace(/^---\n/, `---\n${block}\n`),
		);
		await h.f.svc.tasks.refresh();
		expect(h.f.svc.tasks.unreadableCards()).toEqual([]);
		expect(await judged(holder)).toContain(R);
		await h.f.commitOnMain("flag.txt", "");
		await red.sweep();
		await h.f.commitOnMain("flag.txt", "y\n");
		await red.sweep();
		expect((await red.maintenance().redItems())[0]).toMatchObject({
			stoppedBefore: true,
		});
	}, 240_000);
});
