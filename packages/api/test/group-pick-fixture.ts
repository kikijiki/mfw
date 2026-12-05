import { engineKv, mergeJobs } from "@mfw/db/schema";
import { asc, eq } from "drizzle-orm";
import { git } from "../../daemon/src/git.ts";
import type { GroupFixture } from "../../daemon/test/support/group-fixture.ts";
import { createCaller } from "../src/root.ts";

/** Two competing attempts on one task, settled, and what the tests ask of them. */

export interface Picked {
	taskId: string;
	groupId: string;
	runIds: string[];
	/** The attempt picked, by its place in `runIds`. */
	winner: number;
	readonly api: ReturnType<typeof createCaller>;
	task(): Promise<string | undefined>;
	bundle(): ReturnType<ReturnType<typeof createCaller>["review"]["bundle"]>;
	commit(attempt: number): Promise<string>;
	/** Approve what the review shows, or, with `attempt`, name that attempt's
	 *  commit, as a stale page or a script would. "queued", or the refusal. */
	approve(attempt?: number): Promise<string>;
	jobs(): Promise<{ attempt: number; state: string }[]>;
	group(): Promise<{ status: string; winnerRunId: string | null }>;
	/** Tick the queue until it has nothing more to do. */
	drain(): Promise<void>;
	passes(n: number): Promise<void>;
	/** The place in `runIds` of the attempt whose file is on main; null: none. */
	landed(): Promise<number | null>;
	/** Let a queue held by `pause` go on. */
	resume(): Promise<void>;
}

export interface PairOptions {
	task?: Record<string, unknown>;
	/** Attempts whose run fails the task's check, by place. */
	fail?: number[];
	/** Neither attempt could be given to a reviewer whole: the owner judges. */
	parked?: boolean;
	/** More files both attempts commit, by path. */
	files?: Record<string, string>;
}

export async function settledPair(
	f: GroupFixture,
	o: PairOptions = {},
): Promise<Picked> {
	const taskId = await f.task("compete", o.task ?? {});
	const proposed = await f.act("spawn_attempts", {
		taskId,
		variants: [{ model: "sonnet" }, { model: "opus" }],
		selection: "brain",
	});
	const runIds = (proposed.result?.runIds ?? []) as string[];
	const groupId = String(proposed.result?.groupId);
	await f.control({
		fail: (o.fail ?? []).map((i) => runIds[i] ?? ""),
		...(o.files ? { files: o.files } : {}),
	});
	await f.svc.scheduler.tick();
	await f.until(
		async () => {
			const rows = await Promise.all(
				runIds.map((id) => f.svc.registry.get(id)),
			);
			return rows.every(
				(r) => r && ["completed", "failed", "killed"].includes(r.state),
			);
		},
		{ what: "the attempts to settle", timeoutMs: 90_000 },
	);
	if (o.parked) {
		for (const runId of runIds) {
			await f.svc.registry.beginStep(runId, "critic");
			await f.svc.registry.finishStep(runId, "critic", {
				status: "failed",
				cause: "change_not_whole",
			} as never);
		}
		await f.svc.brainRuntime.executor.settleGroups();
	}
	return picture(f, taskId, groupId, runIds);
}

/** What the tests ask of a task and the runs made for it. */
function picture(
	f: GroupFixture,
	taskId: string,
	groupId: string,
	runIds: string[],
): Picked {
	const project = f.svc.name;
	const api = () => createCaller({ orchestrator: f.orchestrator });
	const place = (id: string) => runIds.indexOf(id);
	const commit = async (attempt: number) => {
		const shown = await api().review.bundle({
			project,
			taskId,
			runId: runIds[attempt] as string,
		});
		if (shown.change.state !== "read") throw new Error("attempt unreadable");
		return shown.change.commit;
	};
	return {
		taskId,
		groupId,
		runIds,
		winner: 0,
		get api() {
			return api();
		},
		task: async () => (await f.svc.tasks.get(taskId))?.status,
		bundle: () => api().review.bundle({ project, taskId }),
		commit,
		async approve(attempt) {
			const shown = await api().review.bundle({ project, taskId });
			if (shown.change.state !== "read") return "no change to show";
			const named =
				attempt === undefined ? shown.change.commit : await commit(attempt);
			try {
				await api().tasks.approve({
					project,
					id: taskId,
					commit: named,
					unshown: shown.files.filter((x) => x.unshown).map((x) => x.key),
					checksHash: shown.checkPlan?.hash,
				});
				return "queued";
			} catch (e) {
				return (e as Error).message;
			}
		},
		jobs: async () =>
			(
				await f.svc.handle.db
					.select()
					.from(mergeJobs)
					.orderBy(asc(mergeJobs.id))
			)
				.map((j) => ({ attempt: place(j.runId), state: j.state }))
				.sort((a, b) => a.attempt - b.attempt),
		async group() {
			const g = await api().groups.get({ project, groupId });
			return { status: g.status, winnerRunId: g.winnerRunId };
		},
		async drain() {
			for (let i = 0; i < 8; i++) {
				const out = await f.svc.mergeQueue.tick();
				if (out === "idle" || out === "paused") return;
			}
		},
		async passes(n) {
			for (let i = 0; i < n; i++) {
				await f.svc.supervisor.pass();
				await Bun.sleep(100);
			}
		},
		async landed() {
			const shown = await git(["show", "main:feature.txt"], f.root);
			if (shown.exitCode !== 0) return null;
			return place(shown.stdout.trim().split(" ").pop() ?? "");
		},
		resume: async () => {},
	};
}

/**
 * One run, no attempts, of a task that asks for no review. mfw brings it there
 * all the same (what the task's checks were is lost), the owner approves it, and
 * a red branch keeps the merge waiting until `resume`. `groupId` is empty.
 */
export async function approvedAlone(f: GroupFixture): Promise<Picked> {
	const taskId = await f.task("alone", { createdBy: "brain:decided" });
	const value = { lost: true };
	await f.svc.handle.withTx((tx) =>
		tx
			.insert(engineKv)
			.values({
				key: `checks_baseline:task:${taskId}`,
				value,
				updatedAt: new Date(),
			})
			.onConflictDoUpdate({ target: engineKv.key, set: { value } }),
	);
	const spawned = await f.spawn(taskId);
	const [runId] = (spawned.result?.runIds ?? []) as string[];
	await f.svc.scheduler.tick();
	await f.until(
		async () => (await f.svc.tasks.get(taskId))?.status === "review",
		{ what: "the run to wait in review", timeoutMs: 90_000 },
	);
	const p = picture(f, taskId, "", [String(runId)]);
	p.resume = await hold(f);
	const approved = await p.approve();
	if (approved !== "queued") throw new Error(`not approved: ${approved}`);
	return p;
}

/** The owner's yes to a held card, through the route their screen uses. */
export async function sayYes(f: GroupFixture, actionId: string): Promise<void> {
	const out = await createCaller({
		orchestrator: f.orchestrator,
	}).brain.resolveDecision({
		project: f.svc.name,
		actionId,
		approve: true,
	});
	if (out.status !== "applied" && out.status !== "accepted")
		throw new Error(`the card was not answered: ${out.status}`);
}

/** A file this machine runs, which both the queue and the lead ask about. */
const HOST_FILE = { "AGENTS.md": "notes for agents\n" };

/**
 * One run of a task that asks for no review, which changes a file this machine
 * runs: the merge queue holds it on a card, and a red branch will keep the merge
 * waiting once the card is answered, until `resume`. `groupId` is empty.
 */
export async function heldHostCard(
	f: GroupFixture,
): Promise<{ p: Picked; actionId: string }> {
	const taskId = await f.task("alone", { createdBy: "brain:decided" });
	await f.control({ files: HOST_FILE });
	const spawned = await f.spawn(taskId);
	const [runId] = (spawned.result?.runIds ?? []) as string[];
	await f.svc.scheduler.tick();
	const card = async () =>
		(await f.svc.brainRuntime.actions.heldActions()).find(
			(row) => row.tool === "host_executed_merge",
		);
	await f.until(
		async () => {
			await f.svc.mergeQueue.tick();
			return (await card()) !== undefined;
		},
		{ what: "the card for files this machine runs", timeoutMs: 90_000 },
	);
	const p = picture(f, taskId, "", [String(runId)]);
	p.resume = await hold(f);
	return { p, actionId: String((await card())?.id) };
}

/** `heldHostCard`, and the owner's yes to it. */
export async function answeredHostCard(f: GroupFixture): Promise<Picked> {
	const { p, actionId } = await heldHostCard(f);
	await sayYes(f, actionId);
	return p;
}

/**
 * Two attempts whose files this machine runs: the lead picks one, which its
 * rights hold on a card, and the owner says yes to the card while a red branch
 * keeps the merge waiting until `resume`.
 */
export async function answeredLeadCard(f: GroupFixture): Promise<Picked> {
	const { p, actionId } = await heldLeadCard(f);
	await sayYes(f, actionId);
	return p;
}

/** `answeredLeadCard` before the owner has answered the card. */
export async function heldLeadCard(
	f: GroupFixture,
): Promise<{ p: Picked; actionId: string }> {
	const p = await settledPair(f, {
		task: { createdBy: "brain:decided" },
		files: HOST_FILE,
	});
	p.resume = await hold(f);
	const proposed = await f.act("select_winner", {
		runId: p.runIds[0],
		rationale: "this one is right",
	});
	if (proposed.status !== "held")
		throw new Error(`the lead's pick was ${proposed.status}, not held`);
	return { p, actionId: proposed.actionId };
}

/**
 * The lead picks an attempt and its merge waits on a red branch; the host gives
 * up on it (parks it); the owner says "try again".
 */
export async function retriedParked(f: GroupFixture): Promise<Picked> {
	const p = await pickedPair(f, {
		by: "lead",
		task: { createdBy: "brain:decided" },
		pause: true,
	});
	const runId = p.runIds[0] as string;
	await f.svc.handle.withTx((tx) =>
		tx
			.update(mergeJobs)
			.set({ state: "parked", error: "rebase conflict in feature.txt" })
			.where(eq(mergeJobs.runId, runId)),
	);
	const [job] = await f.svc.handle.db
		.select({ id: mergeJobs.id })
		.from(mergeJobs)
		.where(eq(mergeJobs.runId, runId));
	await p.api.review.mergeJob.retry({
		project: f.svc.name,
		jobId: Number(job?.id),
	});
	return p;
}

/** Hold the queue as a red branch does, so a queued pick stays queued. */
async function hold(f: GroupFixture): Promise<() => Promise<void>> {
	const value = { red: true, since: 1, branch: "main" };
	await f.svc.handle.withTx((tx) =>
		tx
			.insert(engineKv)
			.values({ key: "main_red", value, updatedAt: new Date() }),
	);
	return () =>
		f.svc.handle.withTx(async (tx) => {
			await tx.delete(engineKv).where(eq(engineKv.key, "main_red"));
		});
}

/** `settledPair`, with attempt 0, the older, picked. */
export async function pickedPair(
	f: GroupFixture,
	o: PairOptions & {
		by: "owner" | "lead";
		/** Run just before the pick. */
		before?: (taskId: string) => Promise<void>;
		/** Hold the queue first, so the pick's job waits until `resume`. */
		pause?: boolean;
	},
): Promise<Picked> {
	const p = await settledPair(f, o);
	await o.before?.(p.taskId);
	if (o.pause) p.resume = await hold(f);
	const runId = p.runIds[0] as string;
	if (o.by === "owner") {
		const out = (await p.api.groups.selectWinner({
			project: f.svc.name,
			groupId: p.groupId,
			runId,
			commit: await p.commit(0),
		})) as { ok: boolean };
		if (!out.ok) throw new Error("the owner's pick was refused");
	} else {
		const out = await f.act("select_winner", {
			runId,
			rationale: "this one is right",
		});
		if (out.status !== "applied")
			throw new Error(`the lead's pick was ${out.status}`);
	}
	return p;
}
