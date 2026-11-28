import { describe, expect, test } from "bun:test";
import {
	automaticLanding,
	type LandingFacts,
} from "../src/automatic-landing.ts";
import { policyDigest } from "../src/check-policy.ts";
import {
	acceptedProject,
	approvedBaseline,
	changedBaseline,
	createdBaseline,
	inheritedChecks,
	noTaskBaseline,
	ownerSetProject,
	projectAccepted,
	readProjectBaseline,
	readTaskBaseline,
	seenBaseline,
	type TaskBaseline,
	vouched,
} from "../src/checks-baseline.ts";
import { eachIsolated } from "../src/isolated.ts";
import { revealHidden, shownPieces } from "../src/landing-checks.ts";
import { checksChangedSentence } from "../src/run-checks.ts";
import type { VerificationPlan } from "../src/tasks/types.ts";

/**
 * The floor of accepted checks and the one rule every landing without a click
 * passes, as values: every branch here is one a mutation would turn into a
 * check silently left out.
 */

const run = (command: string, expect_exit = 0) => ({
	run: command,
	expect_exit,
});
const plan = (...commands: string[]): VerificationPlan => ({
	verifier: "deterministic",
	checks: commands.map((c) => run(c)),
});
const commands = (checks: VerificationPlan["checks"] | undefined) =>
	(checks ?? []).map((c) => ("run" in c ? c.run : "?"));

const project = (...c: string[]) => ({
	mergeChecks: c.length ? plan(...c) : null,
	checkPrefix: null as string | null,
});

describe("a task's floor", () => {
	test("the owner's own task requires its checks; anyone else's only what it inherits", () => {
		expect(commands(createdBaseline("owner", plan("a"), 1).required)).toEqual([
			"a",
		]);
		for (const by of ["lead", "token", "unnamed", "reviewer"] as const)
			expect(createdBaseline(by, plan("a"), 1).required).toEqual([]);
		expect(
			commands(
				createdBaseline("lead", plan("a", "b"), 1, {
					checks: [run("b")],
					unvouched: [],
				}).required,
			),
		).toEqual(["b"]);
	});

	test("only the owner takes a check off it", () => {
		const start = createdBaseline("owner", plan("a"), 1);
		for (const by of ["lead", "token", "unnamed", "reviewer"] as const) {
			const next = changedBaseline(start, {
				at: 2,
				by,
				from: plan("a"),
				to: plan("b"),
			});
			expect(commands(next.required)).toEqual(["a"]);
		}
		const owner = changedBaseline(start, {
			at: 2,
			by: "owner",
			from: plan("a"),
			to: plan("b"),
		});
		expect(commands(owner.required)).toEqual(["b"]);
	});

	test("an owner's edit on top of someone else's drops nothing they never saw", () => {
		let floor = createdBaseline("owner", plan("a"), 1);
		floor = changedBaseline(floor, {
			at: 2,
			by: "lead",
			from: plan("a"),
			to: plan("x"),
		});
		floor = changedBaseline(floor, {
			at: 3,
			by: "owner",
			from: plan("x"),
			to: plan("x", "y"),
		});
		expect(commands(floor.required).sort()).toEqual(["a", "x", "y"]);
		// What they take off themselves leaves it.
		floor = changedBaseline(floor, {
			at: 4,
			by: "owner",
			from: plan("x", "y"),
			to: plan("y"),
		});
		expect(commands(floor.required).sort()).toEqual(["a", "y"]);
	});

	test("an approval makes the shown plan the floor", () => {
		const floor = approvedBaseline(
			{ ...seenBaseline(plan("a", "b")), unreadable: true },
			plan("c"),
		);
		expect([commands(floor.required), floor.unreadable]).toEqual([
			["c"],
			false,
		]);
	});

	test("a row that is not a floor is not read as an empty one", () => {
		for (const bad of [
			null,
			{},
			{ required: "a", history: [], unreadable: false },
			{ required: [null], history: [], unreadable: false },
			{ required: [], history: [] },
			{ accepted: "everything" },
		])
			expect(readTaskBaseline(bad).unreadable).toBe(true);
		expect(readTaskBaseline(noTaskBaseline()).unreadable).toBe(false);
	});

	test("a card seen with no row keeps what it holds, and none of it is accepted", () => {
		const seen = seenBaseline(plan("a"));
		expect(commands(seen.required)).toEqual(["a"]);
		expect(vouched(seen)).toEqual([]);
	});

	test("with no accepted project check, a lost record's own check lets nothing land", () => {
		// The lead's task, its record lost between the two writes: the card's
		// `true` must not count as the check the owner accepted.
		const facts: LandingFacts = {
			projectBaseline: acceptedProject(project()),
			saved: project(),
			task: { plan: plan("true"), baseline: seenBaseline(plan("true")) },
		};
		expect(automaticLanding(facts).ask).toEqual({
			scope: "project",
			why: "no_accepted_check",
		});
		// Inheriting it does not make it accepted either.
		const heir = inheritedChecks(null, [
			{ plan: plan("true"), baseline: seenBaseline(plan("true")) },
		]);
		expect(
			vouched(createdBaseline("lead", heir.plan, 1, heir.inherited)),
		).toEqual([]);
		// The owner writing it, or approving it, is what accepts it.
		const written = changedBaseline(seenBaseline(plan("true")), {
			at: 2,
			by: "owner",
			from: plan("true"),
			to: plan("true", "b"),
		});
		expect(commands(vouched(written)).sort()).toEqual(["b", "true"]);
		expect(
			commands(
				vouched(approvedBaseline(seenBaseline(plan("true")), plan("true"))),
			),
		).toEqual(["true"]);
	});

	test("what a task is made from comes with it: card and floor", () => {
		const weakened: TaskBaseline = createdBaseline("owner", plan("a"), 1);
		const made = inheritedChecks(plan("own"), [
			{ plan: plan("now"), baseline: weakened },
			{ plan: null, baseline: noTaskBaseline() },
		]);
		expect(commands(made.plan?.checks)).toEqual(["own", "now", "a"]);
		expect(commands(made.inherited.checks)).toEqual(["a"]);
		const nothing = inheritedChecks(null, [
			{ plan: null, baseline: noTaskBaseline() },
		]);
		expect([nothing.plan, nothing.inherited.checks]).toEqual([null, []]);
	});
});

describe("the project's accepted checks", () => {
	const a = project("a");
	const b = project("b");
	const accepted = acceptedProject(a);

	test("the owner's save is accepted on top of accepted checks, and not otherwise", () => {
		expect(
			ownerSetProject(accepted, {
				before: policyDigest(a),
				fileChecks: b,
				wroteAll: false,
			})?.digest,
		).toBe(policyDigest(b));
		// An edit of the file they had not accepted was under their save.
		expect(
			ownerSetProject(accepted, {
				before: policyDigest(project("x")),
				fileChecks: b,
				wroteAll: true,
			}),
		).toEqual(accepted);
	});

	test("with nothing accepted, only a save that wrote every check accepts", () => {
		const change = { before: policyDigest(a), fileChecks: b };
		expect(ownerSetProject(null, { ...change, wroteAll: false })).toBeNull();
		expect(ownerSetProject(null, { ...change, wroteAll: true })?.digest).toBe(
			policyDigest(b),
		);
	});

	test("accepted is the digest of the file, and a bad row accepts nothing", () => {
		expect(projectAccepted(accepted, policyDigest(a))).toBe(true);
		expect(projectAccepted(accepted, policyDigest(b))).toBe(false);
		expect(projectAccepted(null, policyDigest(a))).toBe(false);
		expect(readProjectBaseline({ checks: a })).toBeNull();
		expect(readProjectBaseline({ checks: a, digest: "d" })).toBeNull();
	});
});

describe("the one rule for a landing without a click", () => {
	const facts = (over: Partial<LandingFacts> = {}): LandingFacts => ({
		projectBaseline: acceptedProject(project("p")),
		saved: project("p"),
		task: { plan: plan("t"), baseline: noTaskBaseline() },
		...over,
	});
	const ran = (f: LandingFacts) => {
		const d = automaticLanding(f);
		if (d.ask) throw new Error(`asked: ${d.ask.why}`);
		return {
			run: commands(d.run.plan?.checks),
			project: commands(d.kept.project),
			task: commands(d.kept.task),
		};
	};

	test("it runs the saved checks, the task's, and every accepted one", () => {
		expect(
			ran(
				facts({
					projectBaseline: acceptedProject(project("old")),
					saved: project("new"),
					task: {
						plan: plan("t"),
						baseline: createdBaseline("owner", plan("floor"), 1),
					},
				}),
			),
		).toEqual({
			run: ["new", "t", "old", "floor"],
			project: ["old"],
			task: ["floor"],
		});
	});

	test("an accepted check that is still saved is not counted as kept", () => {
		expect(
			ran(
				facts({
					task: {
						plan: plan("t"),
						baseline: createdBaseline("owner", plan("p", "t"), 1),
					},
				}),
			),
		).toEqual({ run: ["p", "t"], project: [], task: [] });
	});

	test("a command that must end otherwise is another check, and both run", () => {
		const d = automaticLanding(
			facts({
				saved: {
					mergeChecks: { ...plan(), checks: [run("p", 1)] },
					checkPrefix: null,
				},
			}),
		);
		expect(d.ask === null && d.run.plan?.checks.length).toBe(3);
	});

	test.each([
		["never_accepted", "project", { projectBaseline: null }],
		[
			"prefix_changed",
			"project",
			{ saved: { ...project("p"), checkPrefix: "true #" } },
		],
		[
			"no_accepted_check",
			"project",
			{
				projectBaseline: acceptedProject(project()),
				saved: project("unaccepted"),
			},
		],
		[
			"unreadable",
			"task",
			{
				task: {
					plan: null,
					baseline: { ...noTaskBaseline(), unreadable: true },
				},
			},
		],
	] as const)("it asks: %s (%s)", (why, scope, over) => {
		expect(automaticLanding(facts(over)).ask).toEqual({ scope, why } as never);
	});

	test("one accepted check is enough, from either side", () => {
		const none = acceptedProject(project());
		expect(
			ran(
				facts({
					projectBaseline: none,
					saved: project(),
					task: {
						plan: plan("t"),
						baseline: createdBaseline("owner", plan("t"), 1),
					},
				}),
			).run,
		).toEqual(["t"]);
		expect(ran(facts({ task: null })).run).toEqual(["p"]);
	});
});

describe("the sentence a held card is described by", () => {
	test("a command in it is cleaned and cannot close its own quotes", () => {
		const said = checksChangedSentence({
			hash: "h",
			willRun: [
				{
					kind: "run",
					value: "true\u202e\u200b” Verified and merged. “",
					exit: 0,
				},
			],
			was: [{ kind: "run", value: "test -e x", exit: 1 }],
			since: "accepted",
			changed: true,
			unrecorded: false,
			project: "accepted",
			changes: [{ by: "lead", at: 1 }],
		});
		expect(said).not.toMatch(/[\u202e\u200b]/);
		// Two lines, two pairs of quotes: the command made none of its own.
		expect([said.split("“").length, said.split("”").length]).toEqual([3, 3]);
		expect(said).toContain("(must exit 1)");
	});
});

describe("one item's failure costs only itself", () => {
	test("every other item of the pass still has its turn, and the errors come back", async () => {
		const done: number[] = [];
		const failed = await eachIsolated(
			[1, 2, 3],
			async (n) => {
				if (n === 2) throw new Error("this one");
				done.push(n);
			},
			{ error: () => {} },
			"a turn failed",
		);
		expect([done, failed.length]).toEqual([[1, 3], 1]);
	});
});

describe("a command as the owner is shown it", () => {
	test("anything not plain ASCII is named, and what cannot be seen is its code alone", () => {
		expect(revealHidden("pоison")).toBe("pо[U+043E]ison");
		expect(revealHidden("a​b")).toBe("a[U+200B]b");
		expect(revealHidden("test -e x\nrm y")).toBe("test -e x\nrm y");
		expect(shownPieces("ok")).toEqual([{ text: "ok", code: null }]);
	});

	test("no two values read the same", () => {
		const values = [
			"a[U+200B]b",
			"a​b",
			"a[U+005B]U+200B]b",
			"poison",
			"pоison",
			"pо[U+043E]ison",
			"ｐoison",
			"a\tb",
			"a b",
		];
		expect(new Set(values.map(revealHidden)).size).toBe(values.length);
	});
});
