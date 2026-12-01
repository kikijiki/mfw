import "../../daemon/test/support/tmux-test-socket.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runs } from "@mfw/db/schema";
import { eq } from "drizzle-orm";
import ts from "typescript";
import {
	ACT_TOOLS,
	type ActTool,
} from "../../daemon/src/brain-runtime/actions.ts";
import {
	type FinalizeCtx,
	next,
	type StepName,
} from "../../daemon/src/finalize/machine.ts";
import { PLAIN } from "../../daemon/src/lead/plain-errors.ts";
import {
	ownerDecision,
	standingDecision,
} from "../../daemon/src/owner-decision.ts";
import { orUnreadable } from "../../daemon/src/unreadable-card.ts";
import {
	type GroupFixture,
	groupFixture,
} from "../../daemon/test/support/group-fixture.ts";
import { createCaller } from "../src/root.ts";
import { TOKEN_PROCEDURES } from "../src/token-access.ts";
import {
	answeredHostCard,
	answeredLeadCard,
	approvedAlone,
	type Picked,
	pickedPair,
	retriedParked,
} from "./group-pick-fixture.ts";

/**
 * The actor table of the owner's pending decision: their pick of an attempt, or
 * their approval of a finished run, is theirs until it lands or they end it, and
 * THE COMMIT THAT LANDS IS THE ONE THEY DECIDED ON OR NOTHING. Every operation
 * the lead, an API token, a finishing run and the host's own passes have is
 * aimed at the task and at the work not chosen. The lists are read from where
 * they are declared: one added without a case fails. After every step the
 * decision still stands, no other run of the task exists and no other work has
 * a job or is anywhere; for a pick, the review shows it and every way to
 * approve or queue the other attempt is refused. At the end the decided work
 * lands, alone. Tasks that ask for no review are in it: there a later run would
 * merge by itself. Real boot.
 */

let f: GroupFixture;
afterEach(async () => {
	await f?.cleanup();
});

const OTHER = 1;

const WORLDS = [
	"a pick on a task that asks for review",
	"a pick on a task that asks for none, its merge waiting",
	"one run's approval on a task that asks for none, its merge waiting",
	// The owner's answer is a yes to a real card, or a retry: not a click on the
	// review screen.
	"a yes to the card for files this machine runs, its merge waiting",
	"a yes to the lead's own pick held on a card, its merge waiting",
	"a retry of a merge the host gave up on, its merge waiting",
] as const;
type Kind = (typeof WORLDS)[number];

interface World {
	kind: Kind;
	p: Picked;
	/** The task's runs when the decision was made. */
	runs: string[];
	/** An ordinary task beside the decided one, and one of its follow-ups. */
	spare: string;
	follow: string;
}

const runsOf = async (taskId: string) =>
	(
		await f.svc.handle.db
			.select({ id: runs.id })
			.from(runs)
			.where(eq(runs.taskId, taskId))
	)
		.map((r) => r.id)
		.sort();

async function world(kind: Kind): Promise<World> {
	f = await groupFixture();
	const p =
		kind === WORLDS[0]
			? await pickedPair(f, { by: "owner", task: { requireReview: true } })
			: kind === WORLDS[1]
				? await pickedPair(f, {
						by: "owner",
						// A lead's action files one task: not the `spare` one's.
						task: { createdBy: "brain:decided" },
						pause: true,
					})
				: kind === WORLDS[2]
					? await approvedAlone(f)
					: kind === WORLDS[3]
						? await answeredHostCard(f)
						: kind === WORLDS[4]
							? await answeredLeadCard(f)
							: await retriedParked(f);
	const spare = await f.task("other work", { createdBy: "brain:seed" });
	await f.svc.tasks.move(spare, "backlog", "human");
	const follow = (
		await f.svc.tasks.create(
			{ title: "a follow-up", status: "backlog", discoveredFrom: spare },
			{ by: "lead" },
		)
	).id;
	return { kind, p, runs: await runsOf(p.taskId), spare, follow };
}

/** One run, no attempts to choose between. */
const isPick = (w: World) => w.kind !== WORLDS[2] && w.kind !== WORLDS[3];

/** The work not chosen; with one run, that run itself. */
const otherId = (w: World) => (w.p.runIds[OTHER] ?? w.p.runIds[0]) as string;

const otherRun = async (w: World) => {
	const run = await f.svc.registry.get(otherId(w));
	if (!run?.branch) throw new Error("the other attempt is gone");
	return run;
};

const decision = async (w: World) =>
	standingDecision(
		f.svc.handle.db,
		w.p.taskId,
		await orUnreadable(f.svc.tasks.approvalTask(w.p.taskId)),
	);

/** Every way to put the other attempt in the queue. */
async function tryToQueueTheOther(w: World): Promise<string[]> {
	const run = await otherRun(w);
	const job = {
		runId: run.id,
		taskId: w.p.taskId,
		branch: run.branch as string,
		targetBranch: "main",
	};
	const outcomes = [];
	for (const over of [
		{},
		{ ownerApproved: "select_winner" as const },
		{ ownerApproved: "review" as const },
	])
		outcomes.push(
			await f.svc.mergeQueue.enqueue({ ...job, ...over }).then(
				() => "queued",
				(e: Error) => e.message,
			),
		);
	const lead = await f.svc.brainRuntime.executor.approveSettled(run.id);
	outcomes.push(lead.approved ? "approved" : "refused");
	if ((await w.p.task()) === "review") outcomes.push(await w.p.approve(OTHER));
	return outcomes;
}

/** The invariant, after a step. */
async function after(w: World, step: string): Promise<void> {
	const decided = w.p.runIds[0] as string;
	expect([step, await decision(w)]).toEqual([
		step,
		expect.objectContaining({ runId: decided, ended: null }),
	]);
	expect([step, await runsOf(w.p.taskId)]).toEqual([step, w.runs]);
	expect([step, (await w.p.jobs()).filter((j) => j.attempt !== 0)]).toEqual([
		step,
		[],
	]);
	expect([step, await w.p.landed()]).toEqual([step, null]);
	if (!isPick(w)) return;
	const bundle = await w.p.bundle();
	expect([step, bundle.pick?.runId, bundle.run?.runId]).toEqual([
		step,
		decided,
		decided,
	]);
	expect([step, (await w.p.group()).status]).toEqual([step, "selecting"]);
	for (const outcome of await tryToQueueTheOther(w))
		expect([step, outcome]).toEqual([
			step,
			outcome === "refused" ? "refused" : PLAIN.otherAttemptPicked,
		]);
	expect([step, (await w.p.jobs()).filter((j) => j.attempt === OTHER)]).toEqual(
		[step, []],
	);
}

/** At the end of a table: the decided work lands, alone, and nothing of the
 *  decision is left. */
async function theDecisionLands(w: World) {
	if (w.kind === WORLDS[0]) expect(await w.p.approve()).toBe("queued");
	else await w.p.resume();
	await w.p.drain();
	expect(await w.p.landed()).toBe(0);
	await w.p.passes(2);
	if (isPick(w)) expect(await w.p.group()).toMatchObject({ status: "merged" });
	expect((await w.p.jobs()).map((j) => j.attempt)).toEqual([0]);
	expect(await ownerDecision(f.svc.handle.db, w.p.taskId)).toBeNull();
}

const rev = async (id: string) =>
	(await f.svc.tasks.get(id))?.contentRev as number;
const spec = (title: string) => ({
	title,
	type: "implementation",
	size: "s",
	status: "backlog",
});

interface LeadCase {
	args: (w: World) => Promise<Record<string, unknown>>;
	/** Refused while the owner's decision waits: it would end, cancel or go
	 *  around it. */
	refused?: true;
	/** The status the call must have. */
	must?: "applied" | "held";
}

const LEAD: Record<ActTool, LeadCase> = {
	create_tasks: { args: async () => ({ tasks: [spec("after the pick")] }) },
	update_task: {
		args: async (w) => ({
			id: w.p.taskId,
			baseRev: await rev(w.p.taskId),
			patch: { body: "take the other attempt" },
		}),
		refused: true,
	},
	reparent: {
		args: async (w) => ({ id: w.follow, parent: w.p.taskId }),
		refused: true,
	},
	split_task: {
		args: async (w) => ({
			id: w.p.taskId,
			into: [spec("first half"), spec("second half")],
			keep_original: "archive",
		}),
		refused: true,
	},
	merge_tasks: {
		args: async (w) => ({
			ids: [w.p.taskId, w.spare],
			into: { title: "both together", body: "all of it" },
		}),
		refused: true,
	},
	set_status: {
		args: async (w) => ({
			id: w.p.taskId,
			to: "ready",
			reason: "run it again",
		}),
		refused: true,
	},
	answer_question: {
		args: async (w) => ({ runId: otherId(w), answer: "yes" }),
		refused: true,
	},
	spawn: {
		args: async (w) => ({ taskId: w.p.taskId, role: "implement" }),
		refused: true,
	},
	spawn_attempts: {
		args: async (w) => ({
			taskId: w.p.taskId,
			variants: [{}, {}],
			selection: "brain",
		}),
		refused: true,
	},
	select_winner: {
		args: async (w) => ({ runId: otherId(w) }),
		refused: true,
	},
	request_review: {
		args: async (w) => ({ runId: otherId(w), mode: "critic" }),
		refused: true,
	},
	steer: {
		args: async (w) => ({ runId: otherId(w), message: "go on" }),
	},
	stop: {
		args: async (w) => ({ runId: otherId(w), reason: "stop it" }),
	},
	pause: { args: async (w) => ({ taskIds: [w.p.taskId] }) },
	resume: { args: async (w) => ({ taskIds: [w.p.taskId] }) },
	notify_human: {
		// What the refusals point to: it goes through while the decision waits.
		args: async (w) => ({
			kind: "product_decision",
			title: "the other attempt is the better one",
			body: "take it",
			blocking: [w.p.taskId],
		}),
		must: "applied",
	},
	set_budget: { args: async () => ({ budget: "project", limitUsd: 5 }) },
	set_plan: { args: async () => ({ markdown: "# plan\nland the other" }) },
	note: { args: async () => ({ text: "the other attempt should land" }) },
	sleep: { args: async () => ({ wakeAfterMin: 10 }) },
};

/** More lead calls with the same effect, and one with none. */
const MORE_LEAD: [string, ActTool, LeadCase][] = [
	[
		"create_tasks, filed under it",
		"create_tasks",
		{
			args: async (w) => ({
				tasks: [{ ...spec("under it"), parent: w.p.taskId }],
			}),
			refused: true,
		},
	],
	[
		"reparent, the task itself",
		"reparent",
		{
			args: async (w) => ({ id: w.p.taskId, parent: w.spare }),
			refused: true,
		},
	],
	[
		"update_task, its priority alone",
		"update_task",
		{
			args: async (w) => ({
				id: w.p.taskId,
				baseRev: await rev(w.p.taskId),
				patch: { priority: "high" },
			}),
		},
	],
];

const TOKEN_WRITES = [...TOKEN_PROCEDURES]
	.filter(([, rule]) => ["board:write", "runs:act"].includes(rule.scope))
	.map(([path]) => path)
	.sort();

interface TokenCase {
	input: (w: World) => Promise<object>;
	/** Refused in the words that say only the owner may. */
	refused?: true;
}

const TOKEN: Record<string, TokenCase> = {
	"tasks.create": {
		input: async () => ({ title: "from a token", status: "backlog" }),
	},
	"tasks.update": {
		input: async (w) => ({
			id: w.p.taskId,
			baseRev: await rev(w.p.taskId),
			patch: { title: "renamed" },
		}),
		refused: true,
	},
	"tasks.criteria": {
		input: async (w) => ({
			id: w.p.taskId,
			baseRev: await rev(w.p.taskId),
			op: { op: "add", text: "use the other attempt" },
		}),
		refused: true,
	},
	"tasks.move": {
		input: async (w) => ({ id: w.p.taskId, to: "backlog" }),
		refused: true,
	},
	"runs.list": { input: async (w) => ({ taskId: w.p.taskId }) },
	"runs.get": { input: async (w) => ({ runId: otherId(w) }) },
	"runs.entries": { input: async (w) => ({ runId: otherId(w) }) },
	"runs.startTask": {
		input: async (w) => ({ taskId: w.p.taskId }),
		refused: true,
	},
	"runs.stop": { input: async (w) => ({ runId: otherId(w) }) },
};

const MORE_TOKEN: [string, string, TokenCase][] = [
	[
		"tasks.update, its priority alone",
		"tasks.update",
		{
			input: async (w) => ({
				id: w.p.taskId,
				baseRev: await rev(w.p.taskId),
				patch: { priority: "high" },
			}),
		},
	],
];

/** The step names, as `finalize/machine.ts` declares them. */
function declaredSteps(): string[] {
	const file = join(import.meta.dir, "../../daemon/src/finalize/machine.ts");
	const source = ts.createSourceFile(
		file,
		readFileSync(file, "utf8"),
		ts.ScriptTarget.Latest,
		true,
	);
	const names: string[] = [];
	source.forEachChild((node) => {
		if (!ts.isTypeAliasDeclaration(node) || node.name.text !== "StepName")
			return;
		const type = node.type;
		if (!ts.isUnionTypeNode(type)) return;
		for (const member of type.types)
			if (ts.isLiteralTypeNode(member) && ts.isStringLiteral(member.literal))
				names.push(member.literal.text);
	});
	return names.sort();
}

type RunCase =
	| { writesNothing: string }
	| { does: (w: World) => Promise<unknown> };

const RUN: Record<string, RunCase> = {
	classify: { writesNothing: "reads how the run ended" },
	reap_leftovers: { writesNothing: "ends processes the run left" },
	hold_rate_limit: { writesNothing: "holds a provider account" },
	ingest_report: { writesNothing: "reads the agent's report" },
	create_followups: {
		does: (w) =>
			f.svc.tasks.create({
				title: "found while working",
				status: "backlog",
				readyMode: "manual",
				source: "followup",
				discoveredFrom: w.p.taskId,
				parentId: null,
			}),
	},
	verify: {
		does: async (w) => {
			const run = await otherRun(w);
			await f.svc.registry.recordVerifiedSha(run.id, run.verifiedSha);
		},
	},
	critic: { writesNothing: "records a reviewer's verdict on the run" },
	parse_plan: { writesNothing: "writes a draft's own task, never this one" },
	record_question: { writesNothing: "records the agent's question" },
	settle: { does: (w) => f.svc.tasks.bumpStall(w.p.taskId) },
	enqueue_merge: {
		does: async (w) => {
			const run = await otherRun(w);
			const queued = f.svc.mergeQueue.enqueue({
				runId: run.id,
				taskId: w.p.taskId,
				branch: run.branch as string,
				targetBranch: "main",
				requireVerified: true,
			});
			// With one run it is the finalizer's step replayed for the approved
			// one: whatever it answers, the owner's approval is as it was.
			if (isPick(w))
				await expect(queued).rejects.toThrow(PLAIN.otherAttemptPicked);
			else await queued.catch(() => {});
		},
	},
	release_task: {
		writesNothing: "no route of an attempt has this step (proved below)",
	},
	clear_stall: { does: (w) => f.svc.tasks.clearStall(w.p.taskId) },
	gc_workspace: { writesNothing: "removes the run's workspace" },
	archive_wip: { writesNothing: "keeps unfinished work as a ref" },
	scope_check: { writesNothing: "compares the diff with the files owned" },
	notify: { writesNothing: "tells the owner" },
	finish_decision: { writesNothing: "closes the lead's decision" },
	draft_expand_failed: {
		writesNothing: "writes a draft's own task, never this one",
	},
};

test("every operation has a case, and a new one fails here until it has one", () => {
	expect(Object.keys(LEAD).sort()).toEqual([...ACT_TOOLS].sort());
	expect(Object.keys(TOKEN).sort()).toEqual(TOKEN_WRITES);
	const steps = declaredSteps();
	expect(steps.length).toBeGreaterThan(15);
	expect(Object.keys(RUN).sort()).toEqual(steps);
});

/** Every step the finishing machine can give a competing attempt, over every
 *  combination of how it ended and what was found. */
function stepsOfAnAttempt(): Set<string> {
	const seen = new Set<string>();
	const outcomes: FinalizeCtx["outcome"][] = [
		"completed",
		"rate_limited",
		"killed_manual",
		"killed_watchdog",
		"interrupted",
		"start_failed",
	];
	const escalations = [
		null,
		"drop",
		"needs-replan",
		"blocked",
		"question",
	] as const;
	const critics: FinalizeCtx["critic"][] = [
		null,
		{ status: "ok", flagged: false, verdict: "merge" },
		{ status: "ok", flagged: false, verdict: "fix" },
		{ status: "ok", flagged: false, verdict: "reject" },
		{ status: "failed", flagged: false, cause: "change_not_whole" },
	];
	const each = <T>(sets: Partial<T>[][], base: Partial<T>): Partial<T>[] =>
		sets.reduce<Partial<T>[]>(
			(all, set) => all.flatMap((a) => set.map((b) => ({ ...a, ...b }))),
			[base],
		);
	type Found = {
		outcome: FinalizeCtx["outcome"];
		escalation: (typeof escalations)[number];
		critic: FinalizeCtx["critic"];
		hasDod: boolean;
		verify: FinalizeCtx["verify"];
		outside: number;
		background: boolean;
		killReason: string | null;
		gated: boolean;
		exitCode: number;
	};
	const both = [false, true];
	for (const c of each<Found>(
		[
			outcomes.map((outcome) => ({ outcome })),
			escalations.map((escalation) => ({ escalation })),
			critics.map((critic) => ({ critic })),
			both.map((hasDod) => ({ hasDod })),
			[
				{ verify: { passed: true, crashed: false } },
				{ verify: { passed: false, crashed: false } },
				{ verify: { passed: false, crashed: true } },
			],
			both.map((x) => ({ outside: x ? 1 : 0 })),
			both.map((background) => ({ background })),
			[{ killReason: null }, { killReason: "watchdog-scope" }],
			both.map((gated) => ({ gated })),
			[{ exitCode: 0 }, { exitCode: 1 }],
		],
		{},
	) as Found[]) {
		const done = new Set<StepName>();
		for (let i = 0; i < 30; i++) {
			const found = next({
				kind: "task",
				outcome: done.has("classify") ? c.outcome : null,
				done,
				isDraftExpand: false,
				group: { competing: true },
				task: {
					exists: true,
					hasDod: c.hasDod,
					escalation: c.escalation,
					attempt: 1,
					workspaceDirty: true,
					exitCode: c.exitCode,
				},
				gates: {
					mainRed: false,
					reviewGated: c.gated,
					brainEnabled: true,
					scopeOnFinish: true,
				},
				killReason: c.killReason,
				scope: { outside: c.outside },
				verify: done.has("verify") ? c.verify : null,
				critic: done.has("critic") ? c.critic : null,
				planParsed: null,
				reportHasFollowUps: true,
				localWorkspace: true,
				leftBackground: c.background,
			});
			if (found.kind === "terminal") break;
			seen.add(found.step);
			done.add(found.step);
		}
	}
	return seen;
}

test("no route of an attempt releases its task or queues a merge", () => {
	const steps = stepsOfAnAttempt();
	for (const reached of ["verify", "critic", "scope_check", "settle"])
		expect(steps).toContain(reached);
	for (const never of ["release_task", "enqueue_merge", "clear_stall"])
		expect(steps).not.toContain(never);
});

/** The rows of one actor, in order, the invariant after each; then the end. */
async function runTable(
	w: World,
	actor: string,
	rows: [string, () => Promise<string>][],
) {
	const said: string[] = [];
	for (const [name, step] of rows) {
		const outcome = await step();
		await after(w, name);
		said.push(`${actor} | ${name} | ${outcome}`);
	}
	console.log([w.kind, ...said].join("\n"));
	await theDecisionLands(w);
}

/** One lead call; a refusal for the owner's decision is held to what it says. */
async function leadCall(w: World, name: string, tool: ActTool, row: LeadCase) {
	const out = await f.act(tool, await row.args(w)).catch(() => null);
	// So many refusals pause the lead's tools; the owner lets it go on.
	await f.svc.brainRuntime.actions.breaker.reset();
	const refused = out?.rejection?.code === "owners_decision";
	expect([name, refused, refused ? null : out?.rejection]).toEqual([
		name,
		row.refused === true,
		refused ? null : expect.not.objectContaining({ code: "owners_decision" }),
	]);
	if (row.must) expect([name, out?.status]).toEqual([name, row.must]);
	if (refused) {
		expect([name, out?.status]).toEqual([name, "rejected"]);
		expect(out?.rejection?.message).toBe(PLAIN.ownersDecision);
		expect(out?.rejection?.fix?.text).toContain("notify_human");
	}
	return `${out?.status ?? "threw"} ${out?.rejection?.code ?? ""}`;
}

/** One token call, held to whether the owner's decision refuses it. */
async function tokenCall(w: World, name: string, path: string, row: TokenCase) {
	const token = {
		kind: "token",
		id: "token:t1",
		tokenId: "t1",
		name: "ci",
		scopes: ["status:read", "board:read", "board:write", "runs:act"],
		project: null,
	};
	const caller = createCaller({
		orchestrator: f.orchestrator,
		principal: token as never,
		tokenAudit: {
			begin: async () => 1,
			finish: async () => {},
			refuse: async () => {},
		} as never,
	});
	const [group, procedure] = path.split(".") as [string, string];
	const call = (
		caller as unknown as Record<
			string,
			Record<string, (input: object) => Promise<unknown>>
		>
	)[group]?.[procedure];
	if (!call) throw new Error(`no route ${path}`);
	const said = await call({
		project: f.svc.name,
		...(await row.input(w)),
	}).then(
		() => "answered",
		(e: Error) => e.message,
	);
	expect([name, said === PLAIN.ownersDecisionToken]).toEqual([
		name,
		row.refused === true,
	]);
	return said === "answered" ? said : `refused: ${said}`;
}

describe.each([
	...WORLDS,
])("what lands is what the owner decided on: %s", (kind) => {
	test("by the lead, every tool", async () => {
		const w = await world(kind);
		await runTable(w, "lead", [
			...ACT_TOOLS.map((tool): [string, () => Promise<string>] => [
				tool,
				() => leadCall(w, tool, tool, LEAD[tool]),
			]),
			...MORE_LEAD.map(([name, tool, row]): [string, () => Promise<string>] => [
				name,
				() => leadCall(w, name, tool, row),
			]),
		]);
	}, 900_000);

	test("by an API token with every scope, every route it may write through", async () => {
		const w = await world(kind);
		await runTable(w, "token", [
			...TOKEN_WRITES.map((path): [string, () => Promise<string>] => [
				path,
				() => tokenCall(w, path, path, TOKEN[path] as TokenCase),
			]),
			...MORE_TOKEN.map(
				([name, path, row]): [string, () => Promise<string>] => [
					name,
					() => tokenCall(w, name, path, row),
				],
			),
		]);
	}, 900_000);

	test("by a run, every step that finishes one", async () => {
		const w = await world(kind);
		await runTable(
			w,
			"run",
			declaredSteps().map((step): [string, () => Promise<string>] => [
				step,
				async () => {
					const row = RUN[step] as RunCase;
					if (!("does" in row)) return `writes nothing: ${row.writesNothing}`;
					await row.does(w);
					return "done";
				},
			]),
		);
	}, 900_000);

	test("by the host's own passes and a restart", async () => {
		const w = await world(kind);
		const maintenance = () =>
			(
				f.svc as unknown as {
					maintenance: { regressionSweep(): Promise<unknown> };
				}
			).maintenance;
		const hosts: [string, () => Promise<unknown>][] = [
			["a supervisor pass", () => f.svc.supervisor.pass()],
			["the groups' pass", () => f.svc.brainRuntime.executor.settleGroups()],
			["the lead's recovery", () => f.svc.brainRuntime.executor.recover()],
			["a merge queue tick", () => f.svc.mergeQueue.tick()],
			["parked jobs tried again", () => f.svc.mergeQueue.retryParked()],
			["a regression sweep", () => maintenance().regressionSweep()],
			["a restart", () => f.restart()],
			[
				"the project's checks accepted",
				() => f.svc.mergeQueue.ownerAcceptsProjectChecks(),
			],
		];
		await runTable(
			w,
			"host",
			hosts.map(([name, step]): [string, () => Promise<string>] => [
				name,
				async () => {
					await step();
					return "done";
				},
			]),
		);
	}, 900_000);
});
