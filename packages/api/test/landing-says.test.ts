import { afterEach, describe, expect, test } from "bun:test";
import { engineKv } from "@mfw/db/schema";
import { like, or } from "drizzle-orm";
import { mutateConfig } from "../../daemon/src/config.ts";
import type { Maintenance } from "../../daemon/src/maintenance.ts";
import { integDeskGreen, integDeskRed } from "./integ-desk-records.ts";
import type { SeededRun } from "./merge-lifecycle-fixture.ts";
import { type RepairHarness, repairHarness } from "./repair-task-harness.ts";

/**
 * Every sentence a note says of whether work lands comes from what the merge
 * queue admits by, and each is tried on that queue: for a project upgraded from
 * `integ/desk`'s own records, and one whose checks the owner had accepted; the
 * branch red or not; its project checks changed outside the owner's settings or
 * not; a merge waiting or none. A sentence not listed here fails the test.
 */

let h: RepairHarness;
afterEach(async () => {
	await h?.f.cleanup();
});

const KEEP = "test -f README.md";
const R = "! test -s flag.txt";

const maintenance = () =>
	(h.f.svc as unknown as { maintenance: Maintenance }).maintenance;

interface State {
	from: "integ/desk" | "accepted";
	red: boolean;
	changed: boolean;
	waiting: boolean;
}

/** The records this version writes about checks: an upgrade starts without. */
const OURS = [
	"checks_%",
	"run_checks:%",
	"landing_passed:%",
	"sweep_%",
	"merge_approval:%",
	"main_red",
];

async function build(s: State): Promise<SeededRun | null> {
	const upgraded = s.from === "integ/desk";
	h = await repairHarness([KEEP, R], {}, { neverAccepted: upgraded });
	const landed = await h.f.seedReview("landed before", { file: "ok.txt" });
	await h.f.approve(landed.taskId);
	await h.drainAll();
	expect(await h.f.onMain(landed.tip)).toBe(true);
	await maintenance().regressionSweep();
	const green = await h.f.mainHead();
	if (s.red) await h.f.commitOnMain("flag.txt", "x\n");
	if (upgraded) {
		await h.f.svc.handle.withTx((tx) =>
			tx.delete(engineKv).where(or(...OURS.map((k) => like(engineKv.key, k)))),
		);
		const records = s.red
			? integDeskRed(green, landed.taskId, R)
			: integDeskGreen(green);
		await h.f.svc.handle.withTx(async (tx) => {
			for (const [key, value] of Object.entries(records))
				await tx.insert(engineKv).values({ key, value, updatedAt: new Date() });
		});
		await h.f.restart();
	}
	(
		maintenance() as unknown as { deps: { startRepair: () => Promise<null> } }
	).deps.startRepair = async () => null;
	await maintenance().regressionSweep();
	expect(await maintenance().isMainRed()).toBe(s.red);
	if (s.changed)
		await mutateConfig(h.f.home, (config) => {
			const entry = config.projects.find((p) => p.name === "demo");
			entry?.mergeChecks?.checks.push({ run: "test -d .", expect_exit: 0 });
		});
	if (!s.waiting) return null;
	const run = await h.f.seedRun(await h.ownerTask("asks to land"), {
		file: "waits.txt",
	});
	await h.enqueue(run);
	await h.drainAll();
	return run;
}

/** Whether ordinary work, offered now, lands with nobody's click. */
async function ordinaryLands(): Promise<boolean> {
	const run = await h.f.seedRun(await h.ownerTask("ordinary work"), {
		file: `ordinary-${Math.random().toString(36).slice(2)}.txt`,
	});
	await h.enqueue(run);
	await h.drainAll();
	return h.f.onMain(run.tip);
}

const SCOPE = "This affects every task in this project.";
const WAITS = "Merges wait for your one answer.";
const ASKS =
	"Until you answer, nothing lands unless you approve it on its review screen.";
const RED_TOO =
	"The branch is red too: its own note says what holds merges and what lifts it.";
const GOES_ON =
	"Merges go on meanwhile: mfw runs what you accepted beside what is saved.";

/** What each sentence of the project's note claims, tried on the queue. */
const CLAIMS: Record<string, (s: State, w: SeededRun | null) => Promise<void>> =
	{
		[SCOPE]: async () => {},
		[WAITS]: async (_s, waiting) => {
			expect(waiting).not.toBeNull();
			expect(await h.f.onMain((waiting as SeededRun).tip)).toBe(false);
		},
		[ASKS]: async () => {
			expect(await ordinaryLands()).toBe(false);
		},
		[RED_TOO]: async () => {
			expect(await h.notes("main_red")).toHaveLength(1);
			expect(await ordinaryLands()).toBe(false);
		},
		[GOES_ON]: async () => {
			expect(await ordinaryLands()).toBe(true);
		},
	};

const sentences = (text: string) => text.split(/(?<=\.) /);

async function checkNotes(s: State, waiting: SeededRun | null) {
	const [project, ...more] = await h.notes("project_checks");
	expect(more).toEqual([]);
	const never = s.from === "integ/desk";
	const asks = never;
	// While red the queue looks at no job, so none waits on the project yet.
	const waits = s.waiting && asks && !s.red;
	if (!asks && !s.changed) {
		expect(project).toBeUndefined();
		return;
	}
	const said = sentences(project?.card?.why ?? "");
	expect(said).toEqual([
		SCOPE,
		...(waits ? [WAITS] : asks ? [ASKS] : s.red ? [] : [GOES_ON]),
		...(s.red ? [RED_TOO] : []),
	]);
	const count = project?.card?.facts.find((f) => f.label === "Merges waiting");
	expect(count?.value).toBe(waits ? "1" : undefined);
	for (const sentence of said) {
		const claim = CLAIMS[sentence];
		if (!claim) throw new Error(`nothing tries: ${sentence}`);
		await claim(s, waiting);
	}
	if (!waits) return;
	// "your one answer": given, the waiting merge goes.
	await h.f.ok("settings.acceptProjectChecks", {
		hash: (await h.f.svc.mergeQueue.projectChecks()).hash,
		approveCommands: null,
	});
	await h.drainAll();
	expect(await h.f.onMain((waiting as SeededRun).tip)).toBe(true);
}

const BOTH = [false, true];
const table: State[] = (["integ/desk", "accepted"] as const).flatMap((from) =>
	BOTH.flatMap((red) =>
		BOTH.flatMap((changed) =>
			BOTH.map((waiting) => ({ from, red, changed, waiting })),
		),
	),
);

describe("what a note says of whether work lands, tried on the queue", () => {
	for (const s of table)
		test(`from ${s.from}, ${s.red ? "red" : "not red"}, checks ${s.changed ? "changed outside" : "as saved"}, ${s.waiting ? "a merge waiting" : "none waiting"}`, async () => {
			const waiting = await build(s);
			// With nothing to ask, what was offered lands, unless the branch is red.
			if (s.waiting && s.from === "accepted")
				expect(await h.f.onMain((waiting as SeededRun).tip)).toBe(!s.red);
			await checkNotes(s, waiting);
		}, 240_000);

	test("a changed check prefix: old and new are not said to run side by side", async () => {
		await build({
			from: "accepted",
			red: false,
			changed: false,
			waiting: false,
		});
		await mutateConfig(h.f.home, (config) => {
			const entry = config.projects.find((p) => p.name === "demo");
			if (entry) entry.checkPrefix = "env";
		});
		const [note] = await h.notes("project_checks");
		expect(sentences(note?.card?.why ?? "")).toEqual([SCOPE, ASKS]);
		const quoted = note?.card?.quotes?.map((q) => q.text).join(" ") ?? "";
		expect(quoted).not.toContain("runs the accepted ones beside them");
		expect(quoted).toContain("cannot run side by side");
		expect(await ordinaryLands()).toBe(false);
	}, 240_000);
});
