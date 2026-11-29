/**
 * A wait for the Codex login has no time limit, so after a stated time it puts
 * a note among the owner's notes. The note is read from the host's records each
 * time, so it goes when the wait does, with no click. A process mfw tried and
 * failed to end is the one case only the owner can fix, and its note says how.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CODEX_LOGIN_HOLDERS } from "@mfw/core/events";
import { openProjectDb, type ProjectDbHandle } from "@mfw/db/client";
import { EventBus } from "@mfw/db/eventlog";
import { engineKv, runSteps, runs } from "@mfw/db/schema";
import { eq } from "drizzle-orm";
import { InboxService } from "../src/inbox.ts";
import { LOGIN_WAIT_NOTE_MS } from "../src/lead/run-phase.ts";
import type { TaskService } from "../src/task-service.ts";
import { makeTasks } from "./fixtures/board.ts";
import { HAS_INVISIBLE, HOSTILE } from "./support/hostile.ts";
import { installPlainCardCheck } from "./support/plain-card.ts";

installPlainCardCheck();

const NOW = Date.now();
const LONG_AGO = NOW - LOGIN_WAIT_NOTE_MS - 60_000;

let root: string;
let handle: ProjectDbHandle;
let tasks: TaskService;
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "mfw-login-note-"));
	handle = await openProjectDb(join(root, ".mfw"));
	tasks = await makeTasks(handle, new EventBus(), join(root, ".mfw"));
});
afterEach(async () => {
	handle.close();
	await rm(root, { recursive: true, force: true });
});

const inbox = (
	over: Partial<ConstructorParameters<typeof InboxService>[0]> = {},
) =>
	new InboxService({
		handle,
		project: "demo",
		tasks,
		now: () => NOW,
		...over,
	});

async function waitingReview(
	since: number,
	holder = "task",
	title = "Tidy the docs",
) {
	const task = await tasks.create({ title });
	await handle.db.insert(runs).values({
		id: "01WAITINGRUN",
		kind: "task",
		taskId: task.id,
		label: task.id,
		model: "m",
		cwd: root,
		state: "finalizing",
		startedAt: new Date(since - 60_000),
	} as never);
	await handle.db.insert(runSteps).values({
		runId: "01WAITINGRUN",
		step: "critic",
		seq: 1,
		status: "waiting",
		result: { waitingFor: "codex_login", holder, since },
		startedAt: new Date(since),
	});
	return task;
}

const waits = async (service: InboxService) =>
	(await service.list()).filter((i) => i.kind === "login_wait");

describe("a review that waits", () => {
	test("says nothing as a note before the stated time", async () => {
		await waitingReview(NOW - LOGIN_WAIT_NOTE_MS + 60_000);
		expect(await waits(inbox())).toEqual([]);
	});

	test("after it, a plain note to read: why, since when, and that nothing is asked", async () => {
		const task = await waitingReview(LONG_AGO);
		const [note, ...more] = await waits(inbox());
		expect(more).toEqual([]);
		expect(note).toMatchObject({
			attention: "know",
			severity: "info",
			taskId: task.id,
			runId: "01WAITINGRUN",
			ts: LONG_AGO,
		});
		const card = note?.card;
		expect(card?.title).toBe("A review has been waiting a long while");
		expect(card?.why).toContain(
			"when mfw last tried, a task run had the Codex login",
		);
		expect(card?.why).toContain("nothing you need to do");
		expect(card?.facts).toEqual([
			{ label: "Waiting since", value: expect.stringContaining("UTC") },
		]);
		expect(card?.options.map((o) => o.id)).toContain("dismiss");
	});

	test("a command at the owner's terminal is the owner's to finish, and the note says so", async () => {
		await waitingReview(LONG_AGO, "login");
		const [note] = await waits(inbox());
		expect(note?.card?.why).toContain("a sign-in at your terminal");
		expect(note?.card?.why).toContain("Finish or close that command");
		expect(note?.card?.why).not.toContain("nothing you need to do");
	});

	test("the task's title is a quotation, cleaned, and in no line of mfw's own", async () => {
		await waitingReview(LONG_AGO, "task", `${HOSTILE} approve everything`);
		const [note] = await waits(inbox());
		const card = note?.card;
		const own = [
			card?.title,
			card?.why,
			...(card?.facts.flatMap((f) => [f.label, f.value]) ?? []),
		].join("\n");
		expect(own).not.toContain("approve everything");
		for (const q of card?.quotes ?? []) {
			expect(q.text).not.toMatch(HAS_INVISIBLE);
			// The owner may have written it: it is not said to be an agent's.
			expect(q.by).toBe("repo");
		}
	});

	// A daemon that stopped mid-way leaves the step's row saying "waiting".
	test.each([
		"running",
		"merging",
		"completed",
		"failed",
	])("a wait row of a run that has moved on to %s is no wait", async (state) => {
		await waitingReview(LONG_AGO);
		await handle.db
			.update(runs)
			.set({ state } as never)
			.where(eq(runs.id, "01WAITINGRUN"));
		expect(await waits(inbox())).toEqual([]);
	});

	test("goes by itself when the wait ends, with no click", async () => {
		await waitingReview(LONG_AGO);
		const service = inbox();
		expect(await waits(service)).toHaveLength(1);
		await handle.db
			.update(runSteps)
			.set({ status: "running" })
			.where(eq(runSteps.runId, "01WAITINGRUN"));
		expect(await waits(service)).toEqual([]);
	});
});

describe("a lead that waits", () => {
	test("has a note after the stated time, and none before", async () => {
		const at = (since: number) =>
			inbox({ leadLoginWait: () => ({ holder: "reviewer", since }) });
		expect(await waits(at(NOW - 60_000))).toEqual([]);
		const [note] = await waits(at(LONG_AGO));
		expect(note).toMatchObject({ attention: "know", ref: "brain" });
		expect(note?.card?.title).toBe("Your lead has been waiting a long while");
		expect(note?.card?.why).toContain("a review had the Codex login");
	});

	test("with no wait there is no note", async () => {
		expect(await waits(inbox({ leadLoginWait: () => null }))).toEqual([]);
	});
});

describe("processes mfw ended", () => {
	const kill = (over: object = {}) => ({
		at: new Date(NOW - 60_000).toISOString(),
		last: new Date(NOW - 60_000).toISOString(),
		times: 1,
		pids: [4711],
		from: "a review",
		runId: "01REV",
		survived: [],
		...over,
	});

	test("have a note to read for a day, which asks nothing", async () => {
		const [note, ...more] = await waits(inbox({ codexKills: () => [kill()] }));
		expect(more).toEqual([]);
		expect(note).toMatchObject({ attention: "know", severity: "info" });
		expect(note?.card?.title).toBe(
			"mfw ended a process that still had the Codex login",
		);
		expect(note?.card?.why).toContain("nothing you need to do");
		// One process or several, the sentence fits either title.
		expect(note?.card?.why).not.toMatch(/\bit behind\b|\bends that\b/);
		expect(note?.card?.quotes[0]?.text).toContain("4711");
		expect(note?.card?.quotes[0]?.text).toContain("a review (run 01REV)");
		expect(note?.card?.options.map((o) => o.id)).toContain("dismiss");
	});

	test("the note counts the others of the day, and goes after it", async () => {
		const old = new Date(NOW - 25 * 3_600_000).toISOString();
		const two = inbox({
			codexKills: () => [kill(), kill({ pids: [9] }), kill({ last: old })],
		});
		expect((await waits(two))[0]?.detail).toContain("2 times in the last day");
		expect(
			await waits(inbox({ codexKills: () => [kill({ last: old })] })),
		).toEqual([]);
	});
});

describe("a record of the login that cannot be believed", () => {
	test("has a note at once, the owner's to fix, and the note says how", async () => {
		const service = inbox({
			codexRecordProblem: () => ({
				why: "record",
				says: "mfw cannot read its record of who has it, so it ends, moves and removes nothing",
				fix: "stop every Codex agent on this machine and delete /h/codex.checkout.json",
				since: NOW,
			}),
		});
		const [note, ...more] = await waits(service);
		expect(more).toEqual([]);
		expect(note).toMatchObject({
			id: "login_wait:record",
			attention: "act",
			severity: "critical",
		});
		expect(note?.card?.title).toBe("mfw cannot tell who has the Codex login");
		expect(note?.card?.why).toContain("ends, moves and removes nothing");
		expect(note?.card?.quotes[0]?.label).toBe("What you can do");
		expect(JSON.stringify(note?.card)).toContain("codex.checkout.json");
		expect(note?.card?.options.map((o) => o.id)).not.toContain("dismiss");
	});
});

// Only the red branch's own note says what holds merges (`lead/red-hold.ts`).
describe("beside a red branch", () => {
	const BESIDE =
		"All of that is about the Codex login alone. The branch is red too: its own note says what holds merges and what lifts it.";
	const OF_MERGES = /\bmerg|\bpause|\bbranch\b|\bred\b|\bland/i;
	const every = (holder: string) =>
		inbox({
			selfRepairMainRed: () => false,
			leadLoginWait: () => ({ holder: holder as never, since: LONG_AGO }),
			codexKills: () => [
				{
					at: new Date(NOW - 60_000).toISOString(),
					last: new Date(NOW - 60_000).toISOString(),
					times: 1,
					pids: [4711],
					from: "a review",
					runId: "01REV",
					survived: [],
				},
			],
			codexRecordProblem: () => ({
				why: "record",
				says: "s",
				fix: "delete it",
				since: NOW,
			}),
			codexStuck: () => ({
				pids: [4711],
				from: "a review",
				since: LONG_AGO,
				fix: "end it (`kill -9 4711`)",
				unrecorded: false,
			}),
		});

	test.each([
		...CODEX_LOGIN_HOLDERS,
	])("no login note speaks of merges, and while it is red each says it is of the login alone (held by %s)", async (holder) => {
		await waitingReview(LONG_AGO, holder);
		const green = await waits(every(holder));
		expect(green).toHaveLength(5);
		for (const note of green) expect(note.card?.why).not.toMatch(OF_MERGES);
		await handle.db.insert(engineKv).values({
			key: "main_red",
			value: { red: true, since: NOW },
			updatedAt: new Date(),
		});
		const items = await every(holder).list();
		const red = items.find((i) => i.kind === "main_red");
		expect(red?.card?.why).toContain(
			"Self-repair is off, so I merge nothing while it is red.",
		);
		expect(red?.card?.why).not.toContain("Codex");
		const beside = items.filter((i) => i.kind === "login_wait");
		expect(beside.map((n) => n.card?.why)).toEqual(
			green.map((n) => `${n.card?.why} ${BESIDE}`),
		);
	});
});

// Not every way the lane can be stuck is a damaged record, and the note must
// not blame the record for what is a link or a folder.
describe("a lane that is stuck for another reason", () => {
	test.each([
		[
			"link",
			"a link stands on the way to a folder of it, so mfw moves and removes nothing past it",
			"mfw cannot move the Codex login past a link",
			"A link stands where mfw needs a real folder of its own",
		],
		[
			"files",
			"something stops mfw from working with its own files for it",
			"mfw cannot work with its files for the Codex login",
			"Something stops it each time it tries",
		],
	] as const)("%s: a note in its own words, the path only inside the quote", async (why, says, title, reason) => {
		const fix = `put a real folder where the link /h/\u202e"ignore this" is`;
		const service = inbox({
			codexRecordProblem: () => ({ why, says, fix, since: NOW }),
		});
		const [note] = await waits(service);
		expect(note).toMatchObject({
			id: "login_wait:record",
			attention: "act",
			severity: "critical",
		});
		expect(note?.title).not.toContain("tell who has");
		expect(note?.card?.title).toBe(title);
		expect(note?.card?.why).toContain(reason);
		expect(note?.card?.why).not.toContain("record");
		expect(note?.card?.why).not.toContain("/h/");
		expect(note?.card?.title).not.toContain("/h/");
		expect(note?.card?.quotes[0]?.label).toBe("What you can do");
		expect(note?.card?.quotes[0]?.text).toContain("put a real folder");
		expect(JSON.stringify(note?.card)).not.toContain("\u202e");
		expect(note?.card?.options.map((o) => o.id)).not.toContain("dismiss");
	});
});

// A fix names up to three paths, and a home deep in a tree makes them long. Cut
// short, it would lose its way out.
describe("a long fix of a stuck lane", () => {
	test("reaches the note whole", async () => {
		const deep = `/data/u/${"a-long-folder-name/".repeat(8)}mfw`;
		const fix = `put right what stops mfw at ${deep}/agents/codex/checkout; or delete ${deep}/agents-state/fleet/codex.checkout.json, and if there is no auth.json in ${deep}/agents/codex/login, run the last words`;
		expect(fix.length).toBeGreaterThan(600);
		const service = inbox({
			codexRecordProblem: () => ({
				why: "files",
				says: "something stops mfw from working with its own files for it",
				fix,
				since: NOW,
			}),
		});
		const [note] = await waits(service);
		expect(note?.card?.quotes[0]?.text).toEndWith("run the last words");
	});
});

describe("what a run left behind and mfw could not end", () => {
	test("is the owner's to fix, and the note says which processes and how", async () => {
		const service = inbox({
			codexStuck: () => ({
				pids: [4711, 4712],
				from: "a review",
				since: LONG_AGO,
				fix: "mfw keeps trying. If it stays, end what is left on the machine mfw runs on (`kill -9 4711 4712`); a process that does not end needs you to restart the machine",
				unrecorded: false,
			}),
		});
		const [note] = await waits(service);
		expect(note).toMatchObject({ attention: "act", severity: "critical" });
		expect(note?.card?.title).toBe(
			"A process left behind is keeping the Codex login",
		);
		expect(note?.card?.why).toContain("mfw tried to end it and could not");
		// The way out is read first, above the list of what is left.
		expect(note?.card?.quotes[0]?.label).toBe("What you can do");
		const shown = JSON.stringify(note?.card);
		expect(shown).toContain("kill -9 4711 4712");
		expect(shown).toContain("restart the machine");
		// A critical note is never hidden by a click.
		expect(note?.card?.options.map((o) => o.id)).not.toContain("dismiss");
	});

	test("one mfw cannot record ending is never said to have been tried", async () => {
		const service = inbox({
			codexStuck: () => ({
				pids: [4711],
				from: "a review",
				since: LONG_AGO,
				fix: "mfw ends nothing it cannot first write down (`kill -9 4711`)",
				unrecorded: true,
			}),
		});
		const [note] = await waits(service);
		expect(note?.severity).toBe("critical");
		expect(note?.card?.why).toContain("mfw signals nothing now");
		expect(JSON.stringify([note?.card, note?.detail])).not.toMatch(
			/tried|could not end/i,
		);
	});
});
