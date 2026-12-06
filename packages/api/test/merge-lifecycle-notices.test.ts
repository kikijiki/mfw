import { afterEach, describe, expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { engineKv } from "@mfw/db/schema";
import { eq } from "drizzle-orm";
import { cancelSentence } from "../../daemon/src/merge-approval.ts";
import { CARD_SETTLE_MS } from "../../daemon/src/tasks/index.ts";
import {
	type LifecycleFixture,
	lifecycleFixture,
} from "./merge-lifecycle-fixture.ts";

/** What the owner is told when something needs them, and when it does not. */

let f: LifecycleFixture;
afterEach(async () => {
	await f?.cleanup();
});

const notes = async () => (await f.svc.inbox.list()).filter(Boolean);

describe("a card that cannot be read", () => {
	test("is a note that needs the owner, not a task that quietly vanished", async () => {
		f = await lifecycleFixture();
		const task = await f.seedReview("the bad one");
		const path = f.svc.tasks.store.get(task.taskId)?.path as string;
		const text = await readFile(path, "utf8");
		await writeFile(
			path,
			text.replace(
				/^title:.*$/m,
				(line) =>
					`${line}\nverification: {"verifier":"deterministic","checks":[{"run":true}]}`,
			),
		);
		await f.svc.tasks.refresh();
		const found = (await notes()).filter((i) => i.kind === "unreadable_card");
		expect(
			found.map((i) => [i.attention, i.severity, i.detail.endsWith(".md")]),
		).toEqual([["act", "attention", true]]);
		// It cannot be dismissed away, and goes when the card reads again.
		await f.svc.inbox.dismiss(found[0]?.id as string);
		expect((await notes()).some((i) => i.kind === "unreadable_card")).toBe(
			true,
		);
		await writeFile(path, text);
		await f.svc.tasks.refresh();
		expect((await notes()).some((i) => i.kind === "unreadable_card")).toBe(
			false,
		);
	}, 60_000);
});

describe("an approved task whose card stops reading", () => {
	test("is cancelled for that reason", async () => {
		f = await lifecycleFixture();
		await f.setMainRed(true);
		const task = await f.seedReview("goes bad");
		await f.approve(task.taskId);
		const path = f.svc.tasks.store.get(task.taskId)?.path as string;
		const text = await readFile(path, "utf8");
		await writeFile(
			path,
			text.replace(
				/^title:.*$/m,
				(line) =>
					`${line}\nverification: {"verifier":"deterministic","checks":[{"run":true}]}`,
			),
		);
		await f.setMainRed(false);
		await f.drain();
		// Still unreadable a settle time later: then it is believed.
		const index = f.svc.tasks.store as unknown as { clock: () => number };
		const later = Date.now() + CARD_SETTLE_MS;
		index.clock = () => later;
		await f.drain();
		expect((await f.job(task.runId))?.error).toBe(
			cancelSentence("card_unreadable"),
		);
	}, 60_000);
});

describe("a job that errs every time", () => {
	test("goes behind the others at once: the next pass is another's", async () => {
		f = await lifecycleFixture();
		await f.setMainRed(true);
		const first = await f.seedReview("errs");
		const second = await f.seedReview("fine");
		await f.approve(first.taskId);
		await f.approve(second.taskId);
		const bad = (await f.job(first.runId))?.id;
		const queue = f.svc.mergeQueue as unknown as Record<
			string,
			(job: { id: number }) => Promise<unknown>
		>;
		const real = (
			queue.process as (job: { id: number }) => Promise<unknown>
		).bind(queue);
		queue.process = async (job) => {
			if (job.id === bad) throw new Error("injected");
			return real(job);
		};
		await f.setMainRed(false);
		expect(await f.svc.mergeQueue.tick()).toBe("deferred");
		expect(await f.svc.mergeQueue.tick()).toBe("merged");
		expect(await f.onMain(second.tip)).toBe(true);
	}, 60_000);
});

describe("approving what is not waiting for it", () => {
	test("is a plain 409, naming no id", async () => {
		f = await lifecycleFixture();
		const task = await f.svc.tasks.create(
			{ title: "not in review", status: "backlog", readyMode: "manual" },
			{ by: "owner" },
		);
		const reply = await f.api("tasks.approve", { id: task.id });
		expect([reply.status, reply.message]).toEqual([
			409,
			"This task is not waiting for review, so there is nothing to approve.",
		]);
		await f.svc.tasks.move(task.id, "review", "scheduler");
		const bare = await f.api("tasks.approve", { id: task.id });
		expect([bare.status, bare.message]).toEqual([
			409,
			"This task has no work to approve.",
		]);
	}, 60_000);

	test("with no checks named, for a project never accepted, says that", async () => {
		f = await lifecycleFixture({ projectNeverAccepted: true });
		const task = await f.seedReview();
		const reply = await f.api("tasks.approve", {
			id: task.taskId,
			checksHash: undefined,
		});
		expect(reply.status).toBe(409);
		expect(reply.message).toBe(
			"You have not accepted these checks. Read them on the review screen and approve there.",
		);
	}, 60_000);
});

describe("an approval withdrawn before mfw kept records of runs", () => {
	test("the review card still says it was withdrawn", async () => {
		f = await lifecycleFixture();
		await f.setMainRed(true);
		const task = await f.seedReview();
		await f.approve(task.taskId);
		// As an approval from before this was kept: no record of its checks, and
		// none of the run's.
		await f.forgetRunChecks(task.runId);
		const key = `merge_approval:${task.runId}`;
		const [row] = await f.svc.handle.db
			.select()
			.from(engineKv)
			.where(eq(engineKv.key, key));
		const { checks: _checks, ...old } = row?.value as Record<string, unknown>;
		await f.svc.handle.withTx((tx) =>
			tx.update(engineKv).set({ value: old }).where(eq(engineKv.key, key)),
		);
		await f.setMainRed(false);
		await f.drain();
		expect((await f.job(task.runId))?.state).toBe("cancelled");
		const card = (await notes()).find((i) => i.id === `review:${task.taskId}`);
		expect(card?.detail).toContain(cancelSentence("checks_unrecorded"));
	}, 60_000);
});

describe("a landing that ran a check taken off the task", () => {
	test("leaves nothing to answer when nothing was taken off", async () => {
		f = await lifecycleFixture();
		const task = await f.seedReview();
		await f.approve(task.taskId);
		await f.drain();
		expect(
			(await notes()).filter((i) =>
				["checks_kept", "project_checks"].includes(i.kind),
			),
		).toEqual([]);
	}, 60_000);
});
