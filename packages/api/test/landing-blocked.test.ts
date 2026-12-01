import { afterEach, describe, expect, test } from "bun:test";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { events } from "@mfw/db/schema";
import { eq } from "drizzle-orm";
import { ownerNotes } from "./hold-way-out.ts";
import { type RepairHarness, repairHarness } from "./repair-task-harness.ts";

/**
 * A landing git refuses must never stall silently: one note that no click puts
 * away says so, with git's words and the way out, until the work lands. It is
 * tried again when the project folder changes, or after a long while, not on
 * every tick. Real services and bwrap.
 */

let h: RepairHarness;
afterEach(async () => {
	await h?.f.cleanup();
});

const MINUTE = 60_000;

/** The queue's clock, moved by the test. */
function clock() {
	const at = { now: Date.now() };
	(
		h.f.svc.mergeQueue as unknown as { deps: Record<string, unknown> }
	).deps.now = () => at.now;
	return {
		forward: (ms: number) => {
			at.now += ms;
		},
	};
}

const ticks = async (n: number) => {
	for (let i = 0; i < n; i++) await h.f.svc.mergeQueue.tick();
};

const offered = async (title: string, file: string) => {
	const id = await h.ownerTask(title);
	const run = await h.f.seedRun(id, { file });
	await h.enqueue(run);
	return run;
};

const stuckNotes = async () =>
	(await ownerNotes(h)).filter((i) =>
		i.id.startsWith("host_grant:landing_blocked:"),
	);

/** Everything the note shows. */
const shown = (note: unknown) => JSON.stringify(note);

/** Whose words a quoted row of the note is labelled as: "host" is mfw's. */
const saidBy = (
	note: { card?: { quotes?: { label: string; by: string }[] } } | undefined,
	label: string,
) => note?.card?.quotes?.find((q) => q.label === label)?.by;

const deferred = async () =>
	(
		await h.f.svc.handle.db
			.select()
			.from(events)
			.where(eq(events.type, "merge.deferred"))
	).length;

/** Every sentence of the desk's greeting and its one-line meeting form, and
 *  the one note put in front of the owner. */
const greeting = async () => {
	const g = (await h.f.query("lead.glance", {})) as {
		narration: { tone: string; spans: { text: string }[] };
		meeting: { spans: { text: string }[] };
		note: { id: string; title: string; detail: string } | null;
	};
	return {
		tone: g.narration.tone,
		said: g.narration.spans.map((s) => s.text).join(""),
		meeting: g.meeting.spans.map((s) => s.text).join(""),
		note: g.note,
	};
};

const failures = async (taskId: string) =>
	(await h.f.svc.review.bundle(taskId)).mergeJob?.blocked?.failures ?? 0;

describe("a landing git refuses", () => {
	test("is said at once, in git's words, by a note no click puts away, and nowhere as merely queued or calm", async () => {
		h = await repairHarness();
		clock();
		await writeFile(join(h.f.root, "one.txt"), "my own unsaved text\n");
		const run = await offered("blocked one", "one.txt");
		await ticks(2);

		const [note, ...more] = await stuckNotes();
		expect(more).toEqual([]);
		expect(note?.severity).toBe("critical");
		expect(note?.card?.options.map((o) => o.id)).not.toContain("dismiss");
		// git's own words, and the file it names.
		expect(shown(note)).toContain("would be overwritten");
		expect(shown(note)).toContain("one.txt");
		// Drawn as a quote of what was kept, never labelled mfw's own words.
		expect(saidBy(note, "What git said")).toBe("record");
		expect(note?.card?.why).toContain("git refuses");
		await h.f.ok("inbox.dismiss", { itemId: note?.id });
		expect((await stuckNotes()).map((i) => i.id)).toEqual([note?.id as string]);

		const job = (await h.f.svc.review.bundle(run.taskId)).mergeJob;
		expect(job?.state).toBe("queued");
		expect(job?.blocked).toMatchObject({ by: "git", failures: 2 });
		expect(job?.blocked?.said).toContain("one.txt");
		expect((await h.f.svc.mergeQueue.landingNow()).stuck).toBe(true);

		const desk = await greeting();
		expect(desk.tone).not.toBe("calm");
		expect(desk.tone).not.toBe("quiet");
		// mfw's own words about it carry no mark of an unbacked claim.
		expect(desk.note?.id).toBe(note?.id as string);
		expect(JSON.stringify(desk)).not.toContain("claimed, no host record");
		for (const said of [desk.said, desk.meeting]) {
			expect(said).not.toContain("calm");
			expect(said).not.toContain("Calm");
			expect(said).not.toContain("in the merge queue");
		}

		// Its card, its node on the plan and its row among the open runs.
		const card = (await h.f.query("lead.task", { id: run.taskId })) as {
			line: { text: string };
		};
		expect(card.line.text).toContain("keeps failing");
		const plan = (await h.f.query("lead.plan", { lens: "now" })) as {
			nodes: { id: string; note: { kind: string } }[];
		};
		expect(plan.nodes.find((n) => n.id.endsWith(run.taskId))?.note.kind).toBe(
			"stuck",
		);
		const open = (await h.f.query("runs.active", {})) as {
			runId: string;
			state: string;
			landingStuck?: boolean;
		}[];
		expect(open.find((r) => r.runId === run.runId)).toMatchObject({
			state: "merging",
			landingStuck: true,
		});
	}, 400_000);

	test("is tried again when the folder changes or after 15 minutes, and lands, which ends the note", async () => {
		h = await repairHarness();
		const time = clock();
		const mine = join(h.f.root, "one.txt");
		await writeFile(mine, "my own unsaved text\n");
		const run = await offered("blocked one", "one.txt");
		await ticks(2);
		expect(await failures(run.taskId)).toBe(2);

		// Nothing changed: no tick tries it, however many there are.
		await ticks(8);
		time.forward(10 * MINUTE);
		await ticks(3);
		expect(await failures(run.taskId)).toBe(2);
		// After 15 minutes it is tried once more, changed or not.
		time.forward(5 * MINUTE + 1);
		await ticks(3);
		expect(await failures(run.taskId)).toBe(3);
		// Said once, and once more as it came to be said by a note.
		expect(await deferred()).toBe(2);

		// The folder changed: tried again, but not within seconds of the last try.
		await writeFile(join(h.f.root, "scratch.txt"), "unrelated\n");
		time.forward(5_000);
		await ticks(2);
		expect(await failures(run.taskId)).toBe(3);
		time.forward(10_000);
		await ticks(2);
		expect(await failures(run.taskId)).toBe(4);

		await rm(mine);
		time.forward(15_000);
		await ticks(1);
		expect(await h.f.onMain(run.tip)).toBe(true);
		expect(await stuckNotes()).toEqual([]);
		expect((await h.f.svc.mergeQueue.landingNow()).stuck).toBe(false);
		expect((await greeting()).said).not.toContain("cannot");
	}, 400_000);

	test("ends its note when the owner lands the commit by hand", async () => {
		h = await repairHarness();
		clock();
		const mine = join(h.f.root, "one.txt");
		await writeFile(mine, "my own unsaved text\n");
		const run = await offered("blocked one", "one.txt");
		await ticks(2);
		expect(await stuckNotes()).toHaveLength(1);

		// Recorded as landed by what git shows, not by a try of the queue's.
		await rm(mine);
		const { git } = await import("../../daemon/src/git.ts");
		const merged = await git(
			["merge", "-q", "--no-ff", "-m", "by hand", run.tip],
			h.f.root,
		);
		expect(merged.exitCode).toBe(0);
		await ticks(1);
		expect((await h.f.job(run.runId))?.state).toBe("merged");
		expect(await stuckNotes()).toEqual([]);
		expect((await h.f.svc.mergeQueue.landingNow()).stuck).toBe(false);
	}, 400_000);

	test("by a leftover index.lock, is one note for all the work it stops", async () => {
		h = await repairHarness();
		const time = clock();
		const runs = [];
		for (const name of ["one", "two", "three"])
			runs.push(await offered(name, `${name}.txt`));
		const lock = join(h.f.root, ".git", "index.lock");
		await writeFile(lock, "");
		await ticks(9);

		const [note, ...more] = await stuckNotes();
		expect(more).toEqual([]);
		expect(shown(note)).toContain("index.lock");
		for (const run of runs) expect(shown(note)).toContain(run.taskId);
		// Each was tried twice, then left alone while nothing changed.
		for (const run of runs) expect(await failures(run.taskId)).toBe(2);

		await rm(lock);
		time.forward(15_000);
		await h.drainAll();
		for (const run of runs) expect(await h.f.onMain(run.tip)).toBe(true);
		expect(await stuckNotes()).toEqual([]);
	}, 400_000);

	test("keeps nothing else from landing, and moving its task ends the job and the note", async () => {
		h = await repairHarness();
		clock();
		await writeFile(join(h.f.root, "one.txt"), "my own unsaved text\n");
		const blocked = await offered("blocked one", "one.txt");
		await ticks(2);
		const other = await offered("unrelated", "two.txt");
		await ticks(2);
		expect(await h.f.onMain(other.tip)).toBe(true);
		expect(await stuckNotes()).toHaveLength(1);

		// The way out for dropping the work.
		await h.f.ok("tasks.move", { id: blocked.taskId, to: "backlog" });
		expect((await h.f.job(blocked.runId))?.state).toBe("cancelled");
		expect(await stuckNotes()).toEqual([]);
		expect((await h.f.svc.mergeQueue.landingNow()).stuck).toBe(false);
	}, 400_000);

	test("by a ref lock with the branch not checked out, is said the same way", async () => {
		h = await repairHarness();
		const time = clock();
		const { git } = await import("../../daemon/src/git.ts");
		await git(["checkout", "-q", "-b", "mine"], h.f.root);
		const lock = join(h.f.root, ".git", "refs", "heads", "main.lock");
		const run = await offered("one", "one.txt");
		await writeFile(lock, "");
		await ticks(4);
		expect(await failures(run.taskId)).toBe(2);
		const [note] = await stuckNotes();
		expect(shown(note)).toContain("main.lock");

		await rm(lock);
		time.forward(15_000);
		await ticks(1);
		expect(await h.f.onMain(run.tip)).toBe(true);
		expect(await stuckNotes()).toEqual([]);
	}, 400_000);

	test("by an error of mfw's own, again and again, is said too, without its words", async () => {
		h = await repairHarness();
		clock();
		const run = await offered("errs", "one.txt");
		const queue = h.f.svc.mergeQueue as unknown as {
			process: (job: unknown) => Promise<unknown>;
		};
		const real = queue.process.bind(queue);
		queue.process = async () => {
			throw new Error("internal id 01ABC at /secret/place");
		};
		await ticks(2);
		const [note] = await stuckNotes();
		expect(note?.card?.why).toContain("the server log says why");
		expect(shown(note)).not.toContain("/secret/place");
		queue.process = real;
		await ticks(1);
		expect(await h.f.onMain(run.tip)).toBe(true);
		expect(await stuckNotes()).toEqual([]);
	}, 400_000);

	// mfw's git runner refuses before git runs: its words are not git's.
	test("by mfw's own refusal to run git there, is not said to be git's", async () => {
		h = await repairHarness();
		const time = clock();
		const run = await offered("blocked by a check", "one.txt");
		const allow = await refusedByTheRunner(h.f.root);
		await ticks(2);

		const [note] = await stuckNotes();
		expect(note?.card?.why).toContain("I will not run git");
		expect(shown(note)).not.toContain("git refuses");
		expect(shown(note)).not.toContain("What git said");
		// The check's own words, quoted, with what it names and the way out.
		expect(shown(note)).toContain("filter.planted.clean");
		expect(shown(note)).toContain("--unset");
		expect(saidBy(note, "What mfw’s check says")).toBe("record");
		const job = (await h.f.svc.review.bundle(run.taskId)).mergeJob;
		expect(job?.blocked).toMatchObject({ by: "check" });

		allow();
		time.forward(15_000);
		await ticks(1);
		expect(await h.f.onMain(run.tip)).toBe(true);
		expect(await stuckNotes()).toEqual([]);
	}, 400_000);

	// A park with retries left has no note of its own.
	test("that parks to be tried again, twice in a row, is said until the queue gives the task back", async () => {
		h = await repairHarness();
		clock();
		const run = await offered("parks", "one.txt");
		parking();
		await ticks(1);
		expect(await stuckNotes()).toEqual([]);
		expect(await h.f.svc.mergeQueue.retryParked()).toBe(1);
		await ticks(1);
		const job = (await h.f.svc.review.bundle(run.taskId)).mergeJob;
		expect(job).toMatchObject({ state: "parked", blocked: { failures: 2 } });
		expect(await stuckNotes()).toHaveLength(1);
		expect((await greeting()).tone).toBe("attention");

		// With no retry left the merge is over and the task is on the board
		// again: nothing waits to land.
		expect(await h.f.svc.mergeQueue.retryParked()).toBe(1);
		await ticks(1);
		expect((await h.f.job(run.runId))?.state).toBe("abandoned");
		expect((await h.f.svc.tasks.get(run.taskId))?.status).toBe("ready");
		expect(await stuckNotes()).toEqual([]);
		expect((await h.f.svc.mergeQueue.landingNow()).stuck).toBe(false);
	}, 400_000);

	test("keeps its note while a later try of it parks", async () => {
		h = await repairHarness();
		const time = clock();
		await writeFile(join(h.f.root, "one.txt"), "my own unsaved text\n");
		const run = await offered("blocked one", "one.txt");
		await ticks(2);
		const real = parking();
		time.forward(15 * MINUTE);
		await ticks(1);
		expect((await h.f.job(run.runId))?.state).toBe("parked");
		expect(await stuckNotes()).toHaveLength(1);
		expect(await failures(run.taskId)).toBe(3);

		// Tried again, and git's refusal is what the note shows once more.
		real();
		expect(await h.f.svc.mergeQueue.retryParked()).toBe(1);
		await ticks(1);
		expect(await failures(run.taskId)).toBe(4);
		const [note] = await stuckNotes();
		expect(shown(note)).toContain("would be overwritten");
	}, 400_000);
});

/** A repository recorded inside the project whose config sets a key mfw does
 *  not allow: git is not run where it would go into it, so the branch checked
 *  out there is not moved. What is returned unsets that key. */
async function refusedByTheRunner(root: string): Promise<() => void> {
	const own = (cwd: string, ...args: string[]) => {
		const r = Bun.spawnSync(
			["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args],
			{ cwd, stdout: "ignore", stderr: "pipe" },
		);
		if (r.exitCode !== 0) throw new Error(r.stderr.toString());
	};
	const inner = join(root, "inner");
	own(root, "init", "-q", "-b", "main", inner);
	await writeFile(join(inner, "a.txt"), "a\n");
	own(inner, "add", "a.txt");
	own(inner, "commit", "-q", "-m", "a");
	own(root, "-c", "advice.addEmbeddedRepo=false", "add", "inner");
	own(root, "commit", "-q", "-m", "record inner");
	own(inner, "config", "filter.planted.clean", "./planted");
	return () => own(inner, "config", "--unset", "filter.planted.clean");
}

/** Every try from now parks the job, as a killed check does; call what is
 *  returned to let tries run as they do. */
function parking(): () => void {
	const queue = h.f.svc.mergeQueue as unknown as {
		process: (job: unknown) => Promise<unknown>;
		park: (job: unknown, reason: string, kind: "reverify") => Promise<void>;
	};
	const real = queue.process;
	queue.process = async (job) => {
		await queue.park(job, "a check was killed", "reverify");
		return "parked";
	};
	return () => {
		queue.process = real;
	};
}
