import { afterEach, describe, expect, test } from "bun:test";
import type { Maintenance } from "../../daemon/src/maintenance.ts";
import type { SeededRun } from "./merge-lifecycle-fixture.ts";
import { type RepairHarness, repairHarness } from "./repair-task-harness.ts";

/**
 * What the notes say holds merges, and what lets go of them, over: a red
 * branch or not, a project check never seen passing (a typo, or a real one),
 * whether the sweep traced the break to a task, self-repair on or off, and each
 * way out. Every sentence of both notes is listed here as it must read for the
 * state, and what it claims is then tried on the real merge queue. Real
 * services and bwrap. No repair agent is started: what `startRepair` records
 * is a run seeded by the test.
 */

let h: RepairHarness;
afterEach(async () => {
	await h?.f.cleanup();
});

const README = "test -f README.md";
/** Passes while flag.txt is missing or empty: breaks, and can be repaired. */
const R = "! test -s flag.txt";
const TYPO = "test -f READNE.md";
const REAL = "test -f CHANGELOG.md";

const SAY = {
	never: "No landed task is to blame: I have never seen this check pass.",
	unmarked: "I have not marked the branch red for it.",
	refuses: "I refuse any merge whose result does not pass it.",
	filed: "I filed one task to make it pass.",
	noTask: "I have no open task for it.",
	remove: "If the check is wrong, remove it in the project’s settings.",
	red: "I hold the branch as red: I have not seen what it is red for pass on it since that was found failing.",
	run: "While it is red, the one thing I will merge is the repair run I recorded: if that run does not merge, nothing does.",
	traced:
		"While it is red, I will merge only work on the one task I traced it to.",
	escalated:
		"They have failed sweep after sweep, so I merge nothing while it is red, a repair included.",
	untraced:
		"I could not trace it to one task, so I merge nothing while it is red.",
	off: "Self-repair is off, so I merge nothing while it is red.",
	byPass:
		"It lifts when my sweep sees the checks it is red for pass, after a commit of your own or a merge it lets through.",
	byStop:
		"Or at once, when you press “Stop requiring this check” on this note for every check it is red for: that ends the check everywhere it is required.",
	nothingElse:
		"Nothing else lifts it: not archiving, editing or deleting a task, nor taking the check off one or out of the settings.",
	newHolds:
		"Every merge, a repair’s included, also has to pass each project check the branch has never passed.",
	newAlone: "Taking those never-passed checks out does not lift the pause.",
	newBlocksRepair:
		"If one is wrong, take it out all the same: while it stays, a repair that fails it cannot merge.",
	newNothing:
		"Nor does it let anything merge here: what the branch is red for has to pass or be stopped as well.",
	redAlone:
		"Stopping only what the branch is red for lifts the pause, but every merge still has to pass the never-passed checks.",
	filedWaits: "While the branch is red, the task I filed cannot merge either.",
};

interface State {
	/** `traced`: a landed task's check, broken by one landing. `untraced`: the
	 *  project's, broken by the owner's own commit. */
	red: "no" | "traced" | "untraced";
	selfRepair: boolean;
	/** A project check the branch has never passed. */
	fresh: string | null;
	repair?: "escalated" | "recorded";
}

/** What the queue lets through a red branch in this state. */
const admits = (s: State): "run" | "task" | null => {
	if (s.red === "no" || !s.selfRepair || s.repair === "escalated") return null;
	if (s.repair === "recorded") return "run";
	return s.red === "traced" ? "task" : null;
};

const why = (s: State): string => {
	const through = admits(s);
	if (through) return through === "run" ? SAY.run : SAY.traced;
	if (s.repair === "escalated") return SAY.escalated;
	return s.selfRepair ? SAY.untraced : SAY.off;
};

/** What ends either note's reason of a red branch: what waits and what gets
 *  through. */
const pause = (s: State): string[] => (s.red === "no" ? [] : [SAY.red, why(s)]);

/** The rows under it: what lifts the pause, and what a new check holds. */
const rows = (s: State): [string, string[]][] =>
	s.red === "no"
		? []
		: [
				["To lift the pause", [SAY.byPass, SAY.byStop, SAY.nothingElse]],
				...(s.fresh
					? [
							[
								"Never-passed project checks",
								[
									SAY.newHolds,
									SAY.newAlone,
									admits(s) ? SAY.newBlocksRepair : SAY.newNothing,
									SAY.redAlone,
								],
							] as [string, string[]],
						]
					: []),
			];

/** What the reason of the note about the never-passed check must say. */
const aboutNew = (s: State): string[] => [
	SAY.never,
	...(s.red === "no" ? [SAY.unmarked, SAY.refuses] : []),
	s.selfRepair ? SAY.filed : SAY.noTask,
	SAY.remove,
	...pause(s),
	...(s.red !== "no" && s.selfRepair ? [SAY.filedWaits] : []),
];

const sentences = (text: string) => text.split(/(?<=\.) /);

const maintenance = () =>
	(h.f.svc as unknown as { maintenance: Maintenance }).maintenance;
const sweep = () => maintenance().regressionSweep();
const isRed = () => maintenance().isMainRed();

async function note(kind: "main_red" | "new_check_failing") {
	const [item, ...more] = await h.notes(kind);
	expect(more).toEqual([]);
	return item?.card
		? {
				says: sentences(item.card.why),
				rows: item.card.facts.map(
					(f) => [f.label, sentences(f.value)] as [string, string[]],
				),
				quotes: (item.card.quotes ?? []).map((q) => q.text).join("\n"),
			}
		: null;
}

/** Both notes, as they must read in this state, every sentence of them: each
 *  names every check that holds merges, and what lifts the hold. */
async function notesSay(s: State) {
	const red = await note("main_red");
	const fresh = await note("new_check_failing");
	expect(red?.says ?? null).toEqual(s.red === "no" ? null : pause(s));
	expect(fresh?.says ?? null).toEqual(s.fresh ? aboutNew(s) : null);
	for (const shown of [red, fresh]) {
		if (!shown) continue;
		expect(shown.rows).toEqual(rows(s));
		if (s.red !== "no") expect(shown.quotes).toContain(R);
		if (s.fresh !== null) expect(shown.quotes).toContain(s.fresh);
	}
}

interface Built {
	holder: string;
	/** The task whose landing broke the check; null when untraced. */
	culprit: string | null;
	/** The repair run mfw recorded, when the state has one. */
	recorded: () => SeededRun;
}

async function build(s: State): Promise<Built> {
	const project = [README, ...(s.red === "untraced" ? [R] : [])];
	h = await repairHarness(project);
	let recorded: SeededRun | null = null;
	(
		maintenance() as unknown as {
			deps: { startRepair: (task: string) => Promise<unknown> };
		}
	).deps.startRepair = async (task) => {
		if (s.repair !== "recorded") return null;
		recorded ??= await h.f.seedRun(task, { file: "flag.txt", content: "" });
		return { runId: recorded.runId };
	};
	if (!s.selfRepair)
		await h.f.ok("settings.update", { patch: { selfRepairMainRed: false } });
	const holder = await h.ownerTask(
		"the holder",
		s.red === "traced" ? h.plan(R) : undefined,
	);
	expect((await h.land(holder, "a.txt")).landed).toBe(true);
	await sweep();
	let culprit: string | null = null;
	if (s.red === "traced") {
		culprit = await h.ownerTask("the work that breaks it");
		expect((await h.land(culprit, "flag.txt")).landed).toBe(true);
	}
	if (s.fresh) await h.ownerSaves(...project, s.fresh);
	if (s.red === "untraced") await h.f.commitOnMain("flag.txt", "x\n");
	await sweep();
	if (s.repair === "escalated") {
		await sweep();
		await sweep();
	}
	expect(await isRed()).toBe(s.red !== "no");
	return {
		holder,
		culprit,
		recorded: () => {
			if (!recorded) throw new Error("no repair run was recorded");
			return recorded;
		},
	};
}

/** Where a queued run stands once the queue has done all it will. `queued`:
 *  held by the pause alone, never looked at. Checked and refused, it is told by
 *  what failed. */
async function work(run: SeededRun): Promise<string | undefined> {
	await h.enqueue(run);
	await h.drainAll();
	if (await h.f.onMain(run.tip)) return "landed";
	const parked = (await h.f.eventsOfType("merge.parked")).filter(
		(e) => e.runId === run.runId,
	);
	return parked.length > 0
		? String(parked.at(-1)?.payload.reason)
		: (await h.f.job(run.runId))?.state;
}

/** Refused because the merge's own result does not pass `check`. */
const refusedBy = (check: string) =>
	`the merge commit failed verification: run: ${check}`;
/** Lands, unless the never-passed check refuses it. */
const unlessNew = (s: State) => (s.fresh ? refusedBy(s.fresh) : "landed");

async function offer(id: string, file: string, content?: string) {
	const status = await h.f.status(id);
	if (status !== "ready" && status !== "review")
		await h.f.svc.tasks.move(id, "ready", "scheduler");
	return work(
		await h.f.seedRun(id, {
			file,
			...(content === undefined ? {} : { content }),
		}),
	);
}

/** A run that repairs the red check, on a task of its own. */
const someRepair = async () =>
	offer(await h.ownerTask("a repair by someone else"), "flag.txt", "");
/** Work that breaks nothing. */
const harmless = async (n = 1) =>
	offer(await h.ownerTask(`other work ${n}`), `n${n}.txt`);

/** The work the red branch admits, offered as a repair. */
async function admittedRepair(s: State, b: Built) {
	const through = admits(s);
	if (through === "task") return offer(b.culprit as string, "flag.txt", "");
	if (b.culprit) await h.f.svc.tasks.move(b.culprit, "ready", "scheduler");
	return work(b.recorded());
}

// ---------- the ways out, each as the owner takes it ----------

/** The owner presses "Stop requiring this check" for what it is red for. */
async function takeOutRed(_s: State, b: Built) {
	for (const item of await maintenance().redItems())
		await h.f.ok("tasks.stopRequiring", { key: item.key });
	expect((await h.f.svc.tasks.heldChecks(b.holder)) ?? []).toEqual([]);
}

/** The never-passed check comes out, in the project's settings. */
const takeOutNew = (s: State) =>
	h.ownerSaves(README, ...(s.red === "untraced" ? [R] : []));

// ---------- the table ----------

const stands = (s: State) => async () => {
	const b = await build(s);
	await notesSay(s);
	const [task] = await h.filed();
	expect(task === undefined).toBe(!(s.selfRepair && s.fresh));
	if (s.red === "no") {
		// Refused for its own result, not held by any pause.
		expect(await someRepair()).toBe(unlessNew(s));
		return;
	}
	// Nothing else gets through, a repair of the very check included.
	expect(await someRepair()).toBe("queued");
	if (task) expect(await offer(task.id, "READNE.md")).toBe("queued");
	const through = admits(s);
	if (!through) {
		if (b.culprit)
			expect(await offer(b.culprit, "flag.txt", "")).toBe("queued");
		return;
	}
	// What is admitted still has to pass every project check.
	expect(await admittedRepair(s, b)).toBe(unlessNew(s));
	// A recorded run is the one thing, whether or not it merges: another run of
	// the same task is held like anyone's.
	if (through === "run" && s.fresh)
		expect(await offer(b.culprit as string, "flag.txt", "")).toBe("queued");
};

const redTakenOut = (s: State) => async () => {
	const b = await build(s);
	await takeOutRed(s, b);
	// At once: no sweep ran.
	expect(await isRed()).toBe(false);
	await notesSay({ ...s, red: "no", repair: undefined });
	expect(await harmless()).toBe(unlessNew(s));
};

const newTakenOut = (s: State) => async () => {
	const b = await build(s);
	await takeOutNew(s);
	const left = { ...s, fresh: null };
	if (s.red === "no") {
		await notesSay(left);
		expect(await harmless()).toBe("landed");
		return;
	}
	expect(await isRed()).toBe(true);
	await notesSay(left);
	if (!admits(s)) {
		expect(await someRepair()).toBe("queued");
		if (b.culprit)
			expect(await offer(b.culprit, "flag.txt", "")).toBe("queued");
		await sweep();
		expect(await isRed()).toBe(true);
		return;
	}
	// The repair that could not merge now does, and the pause lifts.
	expect(await admittedRepair(s, b)).toBe("landed");
	await sweep();
	expect(await isRed()).toBe(false);
};

const bothTakenOut = (s: State) => async () => {
	const b = await build(s);
	await takeOutNew(s);
	await takeOutRed(s, b);
	expect(await isRed()).toBe(false);
	await notesSay({ ...s, red: "no", fresh: null, repair: undefined });
	expect(await harmless()).toBe("landed");
};

const repairedByCommit = (s: State) => async () => {
	await build(s);
	await h.f.commitOnMain("flag.txt", "");
	await sweep();
	expect(await isRed()).toBe(false);
	expect(await harmless()).toBe(unlessNew(s));
};

const named = (s: State) =>
	[
		s.red === "no" ? "not red" : `red, ${s.red}`,
		`self-repair ${s.selfRepair ? "on" : "off"}`,
		s.fresh === TYPO
			? "a mistyped new project check"
			: s.fresh
				? "a new project check"
				: "no new check",
		...(s.repair ? [s.repair] : []),
	].join(", ");

const WAYS = {
	"as it stands": stands,
	"what it is red for stopped": redTakenOut,
	"the new check taken out": newTakenOut,
	"both gone": bothTakenOut,
	"repaired by the owner's commit": repairedByCommit,
};
type Way = keyof typeof WAYS;

const table: [State, Way[]][] = [];
for (const selfRepair of [true, false]) {
	table.push([
		{ red: "no", selfRepair, fresh: TYPO },
		["as it stands", "the new check taken out"],
	]);
	for (const red of ["traced", "untraced"] as const) {
		table.push([
			{ red, selfRepair, fresh: null },
			[
				"as it stands",
				"what it is red for stopped",
				"repaired by the owner's commit",
			],
		]);
		table.push([{ red, selfRepair, fresh: TYPO }, Object.keys(WAYS) as Way[]]);
	}
}
table.push([
	{ red: "no", selfRepair: true, fresh: REAL },
	["as it stands", "the new check taken out"],
]);
table.push([
	{ red: "traced", selfRepair: true, fresh: REAL },
	["as it stands", "the new check taken out"],
]);
table.push([
	{ red: "traced", selfRepair: true, fresh: TYPO, repair: "escalated" },
	["as it stands", "what it is red for stopped", "the new check taken out"],
]);
table.push([
	{ red: "traced", selfRepair: true, fresh: TYPO, repair: "recorded" },
	["as it stands", "the new check taken out"],
]);

for (const [state, ways] of table)
	describe(named(state), () => {
		for (const way of ways) test(way, WAYS[way](state), 120_000);
	});

test("a real new check holds only work whose own result fails it", async () => {
	await build({ red: "no", selfRepair: true, fresh: REAL });
	expect(await harmless()).toBe(refusedBy(REAL));
	expect(await offer(await h.ownerTask("meets it"), "CHANGELOG.md")).toBe(
		"landed",
	);
}, 120_000);
