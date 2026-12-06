import { afterEach, describe, expect, test } from "bun:test";
import { chmod, readFile, rm, writeFile } from "node:fs/promises";
import { CARD_SETTLE_MS } from "../../daemon/src/tasks/index.ts";
import {
	type LifecycleFixture,
	lifecycleFixture,
	type SeededRun,
} from "./merge-lifecycle-fixture.ts";

/**
 * One card that cannot be read must cost its own landing and nothing else: its
 * job is cancelled, every other approved task still lands, the board still
 * loads, and the owner's actions on it answer with a sentence.
 */

let f: LifecycleFixture;
afterEach(async () => {
	await f?.cleanup();
});

const NO_POISON = {
	verifier: "deterministic" as const,
	checks: [{ run: "test ! -e poison", expect_exit: 0 }],
};

type Damage = (card: string) => Promise<void>;
const rewrite =
	(change: (text: string) => string): Damage =>
	async (card) => {
		const text = await readFile(card, "utf8");
		const out = change(text);
		if (out === text) throw new Error("the damage did not change the card");
		await writeFile(card, out);
	};

const DAMAGE: Record<string, Damage> = {
	"a check that no longer parses": rewrite((t) =>
		t.replace("test ! -e poison", "true"),
	),
	"invalid YAML frontmatter": rewrite((t) =>
		t.replace("---\n", "---\n: : [ {\n"),
	),
	"a missing required field": rewrite((t) => t.replace(/^title:.*\n/m, "")),
	"a huge unreadable card": rewrite((t) =>
		t.replace("test ! -e poison", `[${"x,".repeat(400_000)}x]`),
	),
	"a deleted file": (card) => rm(card),
	"no permission to read it": (card) => chmod(card, 0o000),
};

/** With no check on either task, a landing needs no sandbox to be reached. */
async function twoApproved({ checks = true } = {}) {
	f = await lifecycleFixture();
	const bad = await f.seedReview("the card that goes bad");
	if (checks)
		await f.svc.tasks.edit(
			bad.taskId,
			{ verification: NO_POISON },
			{ by: "owner" },
		);
	const good = await f.seedReview("an unrelated approved task");
	await f.setMainRed(true);
	await f.approve(bad.taskId);
	await f.approve(good.taskId);
	const card = f.svc.tasks.store.get(bad.taskId)?.path as string;
	return { bad, good, card };
}

/** What a serving daemon does between two looks at the board, a few times over,
 *  each look long enough after the last that what it still shows is believed. */
async function passes() {
	const index = f.svc.tasks.store as unknown as { clock: () => number };
	const clock = index.clock;
	let later = 0;
	index.clock = () => clock() + later;
	await f.setMainRed(false);
	for (let i = 0; i < 6; i++) {
		await f.svc.tasks.refresh();
		await f.drain();
		await f.svc.mergeQueue.retryParked();
		later += CARD_SETTLE_MS;
	}
	await f.svc.tasks.load();
	await f.drain();
}

async function onlyTheGoodOneLanded(bad: SeededRun, good: SeededRun) {
	expect(await f.onMain(good.tip)).toBe(true);
	expect(await f.status(good.taskId)).toBe("done");
	expect(await f.onMain(bad.tip)).toBe(false);
}

const noRawSchema = (message: string | null) => {
	expect(message ?? "").not.toContain('"code"');
	expect(message ?? "").not.toContain("invalid_");
	expect(message ?? "").not.toMatch(/^\s*[[{]/);
};

/** Every owner action on the card answers 200 or 409, with a sentence. */
async function ownerActionsAnswer(bad: SeededRun) {
	const calls: [string, object][] = [
		["tasks.update", { id: bad.taskId, patch: { verification: NO_POISON } }],
		["tasks.update", { id: bad.taskId, patch: { title: "renamed" } }],
		["tasks.approve", { id: bad.taskId }],
		["tasks.reject", { id: bad.taskId, reason: "no" }],
		["tasks.move", { id: bad.taskId, to: "backlog" }],
		["tasks.remove", { id: bad.taskId }],
	];
	const wrong: string[] = [];
	for (const [path, input] of calls) {
		const reply = await f.api(path, input);
		if (reply.status !== 200 && reply.status !== 409)
			wrong.push(`${path}: ${reply.status} ${reply.message}`);
		noRawSchema(reply.message);
	}
	expect(wrong).toEqual([]);
}

describe("a card that goes bad under a waiting approval", () => {
	for (const [name, damage] of Object.entries(DAMAGE)) {
		for (const when of ["up", "down"] as const) {
			test(`${name}, daemon ${when}: its job is cancelled and the other lands`, async () => {
				const { bad, good, card } = await twoApproved();
				if (when === "down") await f.restart(() => damage(card));
				else await damage(card);

				await passes();

				await onlyTheGoodOneLanded(bad, good);
				const job = await f.job(bad.runId);
				expect(job?.state).toBe("cancelled");
				expect(job?.error).toStartWith("Landing is cancelled because ");
				noRawSchema(job?.error ?? null);
				expect((await f.svc.registry.get(bad.runId))?.state).not.toBe(
					"merging",
				);
				await ownerActionsAnswer(bad);
			}, 60_000);
		}
	}

	test("a card fixed on disk is read again", async () => {
		const { bad, good, card } = await twoApproved();
		const original = await readFile(card, "utf8");
		await DAMAGE["a check that no longer parses"]?.(card);
		await passes();
		await onlyTheGoodOneLanded(bad, good);
		await writeFile(card, original);
		await f.svc.tasks.refresh();
		expect(await f.status(bad.taskId)).not.toBeNull();
	}, 60_000);

	test("abandoning the bad card's job before the daemon looked answers 200 or 409", async () => {
		const { bad, card } = await twoApproved();
		await DAMAGE["a check that no longer parses"]?.(card);
		const job = await f.job(bad.runId);
		const reply = await f.api("review.mergeJob.abandon", { jobId: job?.id });
		expect([200, 409]).toContain(reply.status);
		noRawSchema(reply.message);
	}, 60_000);

	test("rejecting the bad card before the daemon looked answers 409 with a sentence", async () => {
		const { bad, card } = await twoApproved();
		await DAMAGE["a check that no longer parses"]?.(card);
		await ownerActionsAnswer(bad);
	}, 60_000);

	test("ten bad cards ahead of one good one do not starve it", async () => {
		f = await lifecycleFixture();
		await f.setMainRed(true);
		const bad: SeededRun[] = [];
		const cards: string[] = [];
		for (let i = 0; i < 10; i++) {
			const run = await f.seedReview(`bad ${i}`);
			await f.svc.tasks.edit(
				run.taskId,
				{ verification: NO_POISON },
				{ by: "owner" },
			);
			await f.approve(run.taskId);
			bad.push(run);
			cards.push(f.svc.tasks.store.get(run.taskId)?.path as string);
		}
		const good = await f.seedReview("the good one");
		await f.approve(good.taskId);
		for (const card of cards)
			await DAMAGE["a check that no longer parses"]?.(card);
		await passes();
		expect(await f.onMain(good.tip)).toBe(true);
		for (const run of bad) expect(await f.onMain(run.tip)).toBe(false);
	}, 120_000);
});

describe("a bad card while the daemon is down", () => {
	test("the project still attaches, reports the card and loads the rest", async () => {
		f = await lifecycleFixture();
		const bad = await f.seedReview("goes bad");
		await f.svc.tasks.edit(
			bad.taskId,
			{ verification: NO_POISON },
			{ by: "owner" },
		);
		const good = await f.seedReview("stays good");
		const card = f.svc.tasks.store.get(bad.taskId)?.path as string;
		await f.restart(
			() => DAMAGE["a check that no longer parses"]?.(card) as Promise<void>,
		);
		expect(await f.status(good.taskId)).toBe("review");
		const notes = await f.eventsOfType("task.quarantined");
		expect(notes.map((n) => String(n.payload.file))).toContain(card);
		noRawSchema(String(notes[0]?.payload.reason));
	}, 60_000);
});

describe("an unexpected error while one job is worked on", () => {
	// Every step of a pass, failing for one job only and every time.
	const STEPS = [
		"targetTip",
		"settle",
		"pinOf",
		"cancelIfWithdrawn",
		"approvedChecks",
		"sourceTip",
		"tryMerge",
		"restoreBoard",
		"ownerAllows",
		"mergeCommitFails",
		"finishMerged",
		"land",
	] as const;

	for (const step of STEPS) {
		test(`${step} always throwing for one job: it is set aside and the other lands`, async () => {
			const { bad, good } = await twoApproved({ checks: false });
			const badJob = await f.job(bad.runId);
			const queue = f.svc.mergeQueue as unknown as Record<
				string,
				(...args: unknown[]) => Promise<unknown>
			>;
			const real = (queue[step] as (...a: unknown[]) => Promise<unknown>).bind(
				queue,
			);
			// `targetTip` is asked by branch name: the bad job is the one in hand.
			let inHand: number | null = null;
			const process = (
				queue.process as (...a: unknown[]) => Promise<unknown>
			).bind(queue);
			queue.process = (job: unknown) => {
				inHand = (job as { id: number }).id;
				return process(job);
			};
			let thrown = 0;
			queue[step] = async (...args: unknown[]) => {
				const first = args[0] as { id?: number } | number | string;
				const mine =
					step === "targetTip" || step === "approvedChecks"
						? inHand === badJob?.id
						: first === badJob?.id ||
							(typeof first === "object" && first?.id === badJob?.id);
				if (mine) {
					thrown++;
					throw new Error(`injected failure in ${step} {"code":"x"}`);
				}
				return real(...args);
			};

			await passes();

			expect(thrown).toBeGreaterThan(0);
			expect(await f.onMain(good.tip)).toBe(true);
			expect(await f.status(good.taskId)).toBe("done");
			expect(await f.onMain(bad.tip)).toBe(false);
			// Set aside with a note, not at the head of the queue for ever.
			const notes = (await f.eventsOfType("merge.parked")).filter(
				(e) => e.runId === bad.runId,
			);
			// A target that cannot be read parks at once, with git's own reason.
			if (step === "targetTip") {
				expect(notes.length).toBeGreaterThan(0);
				return;
			}
			expect(String(notes[0]?.payload.reason)).toContain("unexpected error");
			expect(String(notes[0]?.payload.reason)).not.toContain("injected");
		}, 60_000);
	}

	test("the board read throwing for one task parks its job with a host-written note", async () => {
		const { bad, good } = await twoApproved({ checks: false });
		const read = f.svc.tasks.approvalTask.bind(f.svc.tasks);
		f.svc.tasks.approvalTask = async (id: string) => {
			if (id === bad.taskId) throw new Error('boom {"secret":1}');
			return read(id);
		};
		await passes();
		expect(await f.onMain(good.tip)).toBe(true);
		const notes = (await f.eventsOfType("merge.parked")).filter(
			(e) => e.runId === bad.runId,
		);
		expect(String(notes[0]?.payload.reason)).toContain("unexpected error");
	}, 60_000);
});
