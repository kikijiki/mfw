import { describe, expect, test } from "bun:test";
import {
	type LifecycleFixture,
	lifecycleFixture,
} from "./merge-lifecycle-fixture.ts";

/**
 * A rejection and the queue worker at the same moment. The real queue runs
 * against owner operations sent over HTTP, while barriers on the queue's own
 * reads hold it at each step and a seeded schedule decides what moves next.
 *
 * The invariant: the commit lands on main if and only if its approval still
 * held at the moment of landing. It is judged from outside the queue: what the
 * board said when the branch moved, what each operation was answered and
 * when, and what git says afterwards.
 */

const ROUNDS = 200;
/**
 * Boards the rounds are spread over, each its own daemon on its own project. A
 * round is mostly waiting, on git and on the schedule's own pauses, so side by
 * side the same rounds take a fraction of the time.
 */
const LANES = 4;

/** The queue's dependencies, as boot built them: the barriers wrap these. */
interface Hooked {
	approvalTask: (taskId: string) => Promise<unknown>;
	verifyMerge?: (
		job: unknown,
		sha: string,
		checks: unknown,
	) => Promise<unknown>;
	onLandedPaths?: (paths: readonly string[] | null) => Promise<unknown>;
}
const hooksOf = (f: LifecycleFixture) =>
	(f.svc.mergeQueue as unknown as { deps: Hooked }).deps;

function rng(seed: number): (n: number) => number {
	let a = seed >>> 0;
	return (n) => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return (((t ^ (t >>> 14)) >>> 0) % n) | 0;
	};
}

const OPS = [
	"approve",
	"approve",
	"approve",
	"reject",
	"ready",
	"backlog",
	"review",
	"archive",
	"discard",
	"abandon",
] as const;
type Op = (typeof OPS)[number];

interface Sent {
	op: Op;
	sentAt: number;
	repliedAt: number;
	status: number;
	message: string | null;
	onMainAtReply: boolean;
}

function send(f: LifecycleFixture, op: Op, taskId: string, runId: string) {
	const id = taskId;
	switch (op) {
		case "approve":
			return f.api("tasks.approve", { id });
		case "reject":
			return f.api("tasks.reject", { id, reason: "not what was asked" });
		case "archive":
			return f.api("tasks.move", { id, to: "archived", discard: true });
		case "discard":
			return f.api("tasks.discard", { id });
		case "abandon":
			return f
				.job(runId)
				.then((job) =>
					f.api("review.mergeJob.abandon", { jobId: job?.id ?? 999_999 }),
				);
		default:
			return f.api("tasks.move", { id, to: op });
	}
}

/** Whether a successful `op` takes an approval back. */
const withdraws = (op: Op) => op !== "approve" && op !== "review";
/** Where an operation is sent: at any moment, or while the queue is held there. */
const AIMS = [
	"any",
	"any",
	"after-read",
	"before-landing",
	"landing",
	"landing-read",
] as const;

/** Removes the branch: no later approval of that run can bring it back. */
const destroys = (op: Op) => op === "discard" || op === "archive";

async function round(f: LifecycleFixture, seed: number) {
	const pick = rng(seed);
	const run = await f.seedReview(`round ${seed}`);

	const waiting: { point: string; open: () => void }[] = [];
	const barrier = (point: string) =>
		new Promise<void>((open) => waiting.push({ point, open }));
	const hooks = hooksOf(f);
	const real = { ...hooks };
	/** What the board said each time the branch had just moved. */
	const atLanding: unknown[] = [];
	// Set once the merge commit is verified: the next read is the one made
	// inside the landing section, just before the branch moves.
	let atSection = false;
	hooks.approvalTask = async (id) => {
		await barrier("before-read");
		const facts = await real.approvalTask(id);
		await barrier(atSection ? "landing-read" : "after-read");
		return facts;
	};
	hooks.verifyMerge = async (job, sha, checks) => {
		await barrier("before-landing");
		atSection = true;
		return real.verifyMerge?.(job, sha, checks) ?? { passed: true };
	};
	hooks.onLandedPaths = async (paths) => {
		const task = await f.svc.tasks.approvalTask(run.taskId);
		atLanding.push({
			status: task?.status,
			claimedByGroupId: task?.claimedByGroupId,
		});
		await barrier("landing");
		return real.onLandedPaths?.(paths);
	};

	const script: Op[] = ["approve"];
	for (let i = pick(4) + 1; i > 0; i--) {
		script.push(OPS[pick(OPS.length)] as Op);
	}
	// Sometimes the first thing is not an approval.
	if (pick(5) === 0) script.reverse();
	const aims = script.map((_, i) =>
		i === 0 ? "any" : (AIMS[pick(AIMS.length)] as (typeof AIMS)[number]),
	);

	let clock = 0;
	const sent: Sent[] = [];
	const inflight: Promise<void>[] = [];
	let scriptDone = false;
	let ticking = true;
	// When a tick last found nothing to do, and when one last did something.
	let idleAt = 0;
	let workedAt = Date.now();
	const worker = (async () => {
		for (;;) {
			const wasDone = scriptDone;
			const r = await f.svc.mergeQueue.tick();
			const idle = r === "idle" || r === "deferred" || r === "paused";
			if (idle) idleAt = Date.now();
			else workedAt = Date.now();
			if (wasDone && idle) break;
			await Bun.sleep(1);
		}
		ticking = false;
	})();

	let next = 0;
	let answered = 0;
	let quietSince = Date.now();
	const started = Date.now();
	while (ticking || answered < script.length) {
		if (Date.now() - started > 20_000)
			throw new Error(
				`seed ${seed} stalled: ${script.join(",")}; waiting at ${waiting.map((w) => w.point)}`,
			);
		// An aimed operation waits for the queue to reach its step. One whose
		// step never comes is sent once every operation before it is answered and
		// the queue has had nothing to do for a while. Silence alone does not say
		// that: a step of the queue can take longer on a busy machine.
		const aim = aims[next];
		const there = waiting.some((w) => w.point === aim);
		if (waiting.length > 0) quietSince = Date.now();
		const neverComes =
			answered === next && idleAt - Math.max(quietSince, workedAt) > 150;
		const launch =
			next < script.length &&
			(aim === "any"
				? next === 0 || pick(waiting.length === 0 ? 3 : 6) === 0
				: there || neverComes);
		if (launch) {
			const op = script[next++] as Op;
			const sentAt = ++clock;
			inflight.push(
				send(f, op, run.taskId, run.runId).then(async (reply) => {
					const repliedAt = ++clock;
					sent.push({
						op,
						sentAt,
						repliedAt,
						status: reply.status,
						message: reply.message,
						onMainAtReply: await f.onMain(run.tip),
					});
					answered++;
				}),
			);
		} else if (waiting.length > 0) {
			waiting.splice(pick(waiting.length), 1)[0]?.open();
		}
		if (next >= script.length && answered >= script.length) scriptDone = true;
		// Let the released side run as far as it will, for a random while; an
		// operation sent at a held step gets time to arrive there.
		await Bun.sleep(launch && there ? 25 : pick(12));
	}
	await Promise.all(inflight);
	await worker;
	Object.assign(hooks, real);
	await f.drain();

	const landed = await f.onMain(run.tip);
	const where = `seed ${seed}: ${script.join(",")} → ${sent
		.map((s) => `${s.op}:${s.status}@${s.sentAt}-${s.repliedAt}`)
		.join(" ")} landed=${landed}`;
	const ok = sent.filter((s) => s.status === 200);

	const job = await f.job(run.runId);
	const must = (holds: boolean, what: string) => {
		if (!holds)
			throw new Error(
				`${what}\n${where}\nat landing: ${JSON.stringify(atLanding)}\njob: ${job?.state} ${job?.error}`,
			);
	};

	// 1. At the moment of landing the task still waited in review, unclaimed.
	must(
		JSON.stringify(atLanding) ===
			JSON.stringify(
				landed ? [{ status: "review", claimedByGroupId: null }] : [],
			),
		"the branch moved without a held approval",
	);
	// 2. A rejection is never accepted for work that is on main.
	must(
		ok.every((s) => s.op !== "reject" || !s.onMainAtReply),
		"a rejection was accepted for landed work",
	);
	// 3. Landed only if every withdrawal accepted before it was landed work
	//    was followed by an approval made after it.
	if (landed) {
		must(
			ok.some((s) => s.op === "approve"),
			"landed with no approval",
		);
		for (const w of ok.filter((s) => withdraws(s.op) && !s.onMainAtReply)) {
			must(
				ok.some((a) => a.op === "approve" && a.repliedAt > w.sentAt),
				`landed after ${w.op} withdrew it`,
			);
		}
	}
	// 4. And it did land if some approval was never withdrawn.
	if (!landed && !ok.some((s) => destroys(s.op))) {
		for (const a of ok.filter((s) => s.op === "approve")) {
			must(
				ok.some((w) => withdraws(w.op) && w.repliedAt > a.sentAt),
				`the approval sent at ${a.sentAt} held, yet nothing landed`,
			);
		}
	}
	// 5. The job and the task agree with git.
	if (job) {
		must((job.state === "merged") === landed, "the job disagrees with git");
		must(
			["merged", "cancelled", "abandoned"].includes(job.state),
			"the job did not end",
		);
	}
	return {
		landed,
		refusedWhileLanding: sent.some(
			(s) => s.message === "It's landing right now. Try again in a moment.",
		),
		cancelled: job?.state === "cancelled",
	};
}

describe("withdrawing while the queue works", () => {
	test(`${ROUNDS} randomised interleavings: main moves iff the approval held`, async () => {
		const boards: LifecycleFixture[] = [];
		try {
			// One at a time, so that a boot that fails leaves none half made.
			for (let i = 0; i < LANES; i++) boards.push(await lifecycleFixture());
			const totals = {
				rounds: 0,
				landed: 0,
				kept: 0,
				refused: 0,
				cancelled: 0,
			};
			let broken = false;
			const lanes = await Promise.allSettled(
				boards.map(async (f, lane) => {
					for (let seed = lane + 1; seed <= ROUNDS; seed += LANES) {
						if (broken) return;
						const r = await round(f, seed).catch((e) => {
							broken = true;
							throw e;
						});
						totals.rounds++;
						if (r.landed) totals.landed++;
						else totals.kept++;
						if (r.refusedWhileLanding) totals.refused++;
						if (r.cancelled) totals.cancelled++;
					}
				}),
			);
			for (const lane of lanes)
				if (lane.status === "rejected") throw lane.reason;
			console.log("interleavings", JSON.stringify(totals));
			expect(totals.rounds).toBe(ROUNDS);
			// The schedule reaches each outcome often enough to mean something.
			expect(totals.landed).toBeGreaterThan(20);
			expect(totals.kept).toBeGreaterThan(20);
			expect(totals.cancelled).toBeGreaterThan(20);
			expect(totals.refused).toBeGreaterThan(3);
		} finally {
			for (const f of boards) await f.cleanup();
		}
	}, 560_000);
});
