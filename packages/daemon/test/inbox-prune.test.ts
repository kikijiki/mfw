/**
 * Stored dismissals are dropped once their note is gone for good, so a note
 * that comes back is shown again. A note that still stands, or that a hold or
 * the owner's decision still names, keeps its dismissal.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openProjectDb } from "@mfw/db/client";
import { EventBus } from "@mfw/db/eventlog";
import {
	clarifications,
	engineKv,
	inboxDismissals,
	type MergeJobState,
	mergeJobs,
	runs,
} from "@mfw/db/schema";
import { eq } from "drizzle-orm";
import { GONE_STEP_MS, InboxService, NOTE_GONE_MS } from "../src/inbox.ts";
import { recordDecision } from "../src/owner-decision.ts";
import { makeTasks } from "./fixtures/board.ts";
import { type BrainFixture, brainFixture } from "./support/brain-fixture.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const RUN = "01HHHHHHHHHHHHHHHHHHHHHHHH";

async function fixture() {
	const root = await mkdtemp(join(tmpdir(), "mfw-inbox-prune-"));
	const handle = await openProjectDb(join(root, ".mfw"));
	const tasks = await makeTasks(handle, new EventBus(), join(root, ".mfw"));
	cleanups.push(async () => {
		handle.close();
		await rm(root, { recursive: true, force: true });
	});
	const clock = { now: Date.now() };
	const hosts: { codexStuck: boolean; held: string[] } = {
		codexStuck: false,
		held: [],
	};
	const inbox = new InboxService({
		handle,
		project: "demo",
		tasks,
		now: () => clock.now,
		heldRuns: async () => hosts.held.map((id) => ({ id })),
		codexStuck: () =>
			hosts.codexStuck
				? {
						pids: [41],
						from: "a run",
						fix: "end them",
						since: 1,
						unrecorded: false,
					}
				: null,
	});
	const stored = async () =>
		(await handle.db.select().from(inboxDismissals))
			.map((d) => d.itemId)
			.sort();
	const put = (...ids: string[]) =>
		handle.db
			.insert(inboxDismissals)
			.values(
				ids.map((itemId) => ({ itemId, dismissedAt: new Date(clock.now) })),
			);
	/** The periodic pass, `after` later. */
	const pass = (after = 0) => {
		clock.now += after;
		return inbox.prune({ goneForMs: NOTE_GONE_MS });
	};
	/** A pass every quarter of an hour for `ms`, as a running server's. */
	const watched = async (ms: number) => {
		let pruned = 0;
		for (let left = ms; left > 0; left -= GONE_STEP_MS)
			pruned += await pass(Math.min(left, GONE_STEP_MS));
		return pruned;
	};
	/** Looked for all through more than the whole wait. */
	const longGone = async () => (await pass()) + (await watched(DAY + MINUTE));
	/** The finished run a merge job or a question belongs to. */
	const run = () =>
		handle.db.insert(runs).values({
			id: RUN,
			kind: "task",
			label: "asks",
			model: "sonnet",
			cwd: root,
			state: "completed",
			startedAt: new Date(),
			finishedAt: new Date(),
		});
	const job = async (state: MergeJobState, taskId?: string) => {
		await run();
		const [row] = await handle.db
			.insert(mergeJobs)
			.values({
				runId: RUN,
				...(taskId ? { taskId } : {}),
				branch: "mfw/x",
				targetBranch: "main",
				state,
				parkRetries: 9,
				enqueuedAt: new Date(),
				updatedAt: new Date(),
			})
			.returning();
		return row?.id;
	};
	return {
		handle,
		tasks,
		inbox,
		clock,
		hosts,
		run,
		job,
		stored,
		put,
		pass,
		watched,
		longGone,
	};
}

describe("a dismissal whose note is gone", () => {
	test("is dropped once it has been missing at every pass for a day", async () => {
		const f = await fixture();
		await f.put("trigger_failed:nightly", "review:MFW-404");
		expect(await f.pass()).toBe(0);
		expect(await f.watched(NOTE_GONE_MS - MINUTE)).toBe(0);
		expect(await f.stored()).toHaveLength(2);
		expect(await f.pass(2 * MINUTE)).toBe(2);
		expect(await f.stored()).toEqual([]);
	});

	test("is not dropped for time no pass saw it missing", async () => {
		const f = await fixture();
		await f.put("review:MFW-404");
		// One missed pass, days with the server stopped, one more missed pass.
		expect(await f.pass()).toBe(0);
		expect(await f.pass(3 * DAY)).toBe(0);
		expect(await f.stored()).toEqual(["review:MFW-404"]);
		// That stretch counted for one step: the rest of the day is still due.
		expect(await f.watched(NOTE_GONE_MS - GONE_STEP_MS - MINUTE)).toBe(0);
		expect(await f.pass(2 * MINUTE)).toBe(1);
	});

	test("counts nothing for a clock set back", async () => {
		const f = await fixture();
		await f.put("review:MFW-404");
		await f.pass();
		await f.watched(DAY / 2);
		await f.pass(-5 * DAY);
		expect(await f.watched(DAY / 2 - MINUTE)).toBe(0);
		expect(await f.pass(2 * MINUTE)).toBe(1);
	});

	test("so that the note is shown when it comes back", async () => {
		const f = await fixture();
		f.hosts.codexStuck = true;
		await f.inbox.dismiss("login_wait:stuck");
		expect(await f.inbox.list()).toEqual([]);
		f.hosts.codexStuck = false;
		expect(await f.longGone()).toBe(1);
		f.hosts.codexStuck = true;
		expect((await f.inbox.list()).map((i) => i.id)).toEqual([
			"login_wait:stuck",
		]);
	});

	test("starts its day again when its note was there at a pass in between", async () => {
		const f = await fixture();
		await f.put("login_wait:stuck");
		await f.pass();
		await f.watched(DAY / 2);
		f.hosts.codexStuck = true;
		await f.pass(MINUTE);
		f.hosts.codexStuck = false;
		expect(await f.pass(MINUTE)).toBe(0);
		expect(await f.watched(DAY / 2 + MINUTE)).toBe(0);
		expect(await f.stored()).toEqual(["login_wait:stuck"]);
	});

	test("keeps its count over a restart of the server", async () => {
		const f = await fixture();
		await f.put("review:MFW-404");
		await f.pass();
		await f.watched(NOTE_GONE_MS - MINUTE);
		const again = new InboxService({
			handle: f.handle,
			project: "demo",
			tasks: f.tasks,
			now: () => f.clock.now + 2 * MINUTE,
		});
		expect(await again.prune({ goneForMs: NOTE_GONE_MS })).toBe(1);
	});

	test("of a note set aside and answered since is dropped too", async () => {
		const f = await fixture();
		await f.put("later:merge_parked:7:0123456789abcdef");
		expect(await f.longGone()).toBe(1);
	});
});

describe("a dismissal that is kept", () => {
	test("is of a note that still stands, however old", async () => {
		const f = await fixture();
		f.hosts.codexStuck = true;
		const task = await f.tasks.create({ title: "look at me" });
		await f.tasks.move(task.id, "ready", "human");
		await f.tasks.move(task.id, "blocked", "human");
		await f.inbox.dismiss("login_wait:stuck");
		await f.inbox.dismiss(`blocked:${task.id}`);
		await f.put("review:MFW-404");
		expect(await f.longGone()).toBe(1);
		expect(await f.stored()).toEqual(
			[`blocked:${task.id}`, "login_wait:stuck"].sort(),
		);
	});

	test("is of a note set aside whose question still stands", async () => {
		const f = await fixture();
		await f.job("parked");
		const [item] = await f.inbox.list();
		await f.inbox.dismiss(item?.id ?? "");
		expect(await f.longGone()).toBe(0);
		expect((await f.inbox.list())[0]?.deferred).toBe(true);
	});

	test("names a run that is held, until the hold ends", async () => {
		const f = await fixture();
		f.hosts.held = [RUN];
		await f.put(`later:approval_pending:${RUN}:0123456789abcdef`);
		await f.put(`login_wait:review:${RUN}`);
		expect(await f.longGone()).toBe(0);
		f.hosts.held = [];
		expect(await f.longGone()).toBe(2);
	});

	test.each([
		["queued"],
		["merging"],
		["rebasing"],
		["reverifying"],
		["parked"],
		["held"],
	] as const)("names work the merge queue still has (%s)", async (state) => {
		const f = await fixture();
		const job = await f.job(state, "MFW-7");
		await f.put(
			"review:MFW-7",
			`failed_run:${RUN}`,
			`later:merge_parked:${job}:0123456789abcdef`,
		);
		expect(await f.longGone()).toBe(0);
		await f.handle.db.update(mergeJobs).set({ state: "merged" });
		expect(await f.longGone()).toBe(3);
	});

	test("names a run whose question has no answer yet", async () => {
		const f = await fixture();
		await f.run();
		await f.handle.db.insert(clarifications).values({
			runId: RUN,
			kind: "task_question",
			items: [],
			createdAt: new Date(),
		});
		await f.put(`later:needs_answer:${RUN}:0123456789abcdef`);
		expect(await f.longGone()).toBe(0);
		await f.handle.db
			.update(clarifications)
			.set({ resolvedAt: new Date() })
			.where(eq(clarifications.runId, RUN));
		expect(await f.longGone()).toBe(1);
	});

	test("names a task the owner's decision stands on", async () => {
		const f = await fixture();
		await f.handle.withTx((tx) => recordDecision(tx, "MFW-9", RUN));
		await f.put("review:MFW-9", "review:MFW-90");
		expect(await f.longGone()).toBe(1);
		expect(await f.stored()).toEqual(["review:MFW-9"]);
	});

	test("is of the note that is said once for the project", async () => {
		const f = await fixture();
		await f.put("default_check:demo");
		expect(await f.longGone()).toBe(0);
	});

	test("is every one, when the notes cannot be read", async () => {
		const f = await fixture();
		await f.put("review:MFW-404");
		await f.pass();
		await f.watched(NOTE_GONE_MS - MINUTE);
		await f.handle.db.insert(engineKv).values({
			key: "main_red",
			value: { red: true, since: 1, causeTaskId: "MFW-1" },
			updatedAt: new Date(),
		});
		const broken = new InboxService({
			handle: f.handle,
			project: "demo",
			tasks: f.tasks,
			now: () => f.clock.now + 2 * MINUTE,
			budgets: {
				pausesForInbox: async () => {
					throw new Error("unreadable");
				},
			},
		});
		await expect(broken.prune({ goneForMs: NOTE_GONE_MS })).rejects.toThrow();
		expect(await f.stored()).toEqual(["review:MFW-404"]);
	});
});

describe("on a running project", () => {
	let fx: BrainFixture | undefined;
	afterEach(async () => {
		await fx?.cleanup();
		fx = undefined;
	});

	test("the maintenance pass drops what is long gone and nothing else", async () => {
		fx = await brainFixture({ brain: null });
		const { svc } = fx;
		const task = await svc.tasks.create({ title: "look at me" });
		await svc.tasks.move(task.id, "ready", "human");
		await svc.tasks.move(task.id, "blocked", "human");
		await svc.inbox.dismiss(`blocked:${task.id}`);
		await svc.inbox.dismiss("review:MFW-404");
		// As earlier passes left it, a second short of the day.
		await svc.handle.db.insert(engineKv).values({
			key: "inbox_gone",
			value: {
				"review:MFW-404": {
					lastAt: Date.now() - MINUTE,
					coveredMs: NOTE_GONE_MS - 1000,
				},
			},
			updatedAt: new Date(),
		});
		svc.supervisor.requestMaintenance();
		const stored = async () =>
			(await svc.handle.db.select().from(inboxDismissals)).map((d) => d.itemId);
		await fx.until(async () => (await stored()).length === 1, {
			what: "the maintenance pass to prune",
		});
		expect(await stored()).toEqual([`blocked:${task.id}`]);
	}, 60_000);
});
