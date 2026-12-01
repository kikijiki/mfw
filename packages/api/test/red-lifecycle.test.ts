import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import ts from "typescript";
import {
	ACT_TOOLS,
	type ActTool,
} from "../../daemon/src/brain-runtime/actions.ts";
import { TOKEN_PROCEDURES } from "../src/token-access.ts";
import { dismissTheRed, redWayOut } from "./hold-way-out.ts";
import { R, type RedHarness, redHarness } from "./red-harness.ts";
import type { RepairHarness } from "./repair-task-harness.ts";

/**
 * A red branch against EVERY operation the lead, an API token and a run have.
 * The three lists are read from where they are declared: the lead's tools
 * (`ACT_TOOLS`), the routes a token may write through (`TOKEN_PROCEDURES`),
 * and the steps that finish a run (`StepName`). One added without a case here
 * fails. After every case the sweep runs again and the branch must still be
 * red for the same check, and the note that carries Stop must be listed, with
 * both of the owner's dismissals tried (`stillRed`). Real services and bwrap.
 */

let h: RepairHarness;
afterEach(async () => {
	await h?.f.cleanup();
});

const KEEP = "test -f README.md";
const check = (run: string) => ({ run, expect_exit: 0 });
const plan = (...runs: string[]) => ({
	verifier: "deterministic",
	checks: runs.map(check),
});
const spec = (title: string, over: object = {}) => ({
	title,
	type: "implementation",
	size: "s",
	status: "backlog",
	...over,
});

interface World {
	red: RedHarness;
	/** Landed tasks of the owner's that carry the check. */
	holders: [string, string];
	/** The lead's follow-ups of the first, not started. */
	follow: [string, string, string, string];
	/** Ordinary work. */
	other: string;
}

async function world(): Promise<World> {
	const red = await redHarness({ holders: 2 });
	h = red.h;
	const holders = red.holders as [string, string];
	const follow = [] as string[];
	for (let i = 0; i < 4; i++)
		follow.push(
			(
				await h.f.svc.tasks.create(
					{
						title: `follow-up ${i}`,
						status: "backlog",
						discoveredFrom: holders[0],
					},
					{ by: "lead" },
				)
			).id,
		);
	return {
		red,
		holders,
		follow: follow as World["follow"],
		other: await h.ownerTask("other work"),
	};
}

const rev = async (id: string) =>
	(await h.f.svc.tasks.get(id))?.contentRev as number;

/** What came of one case; `changed` ones must really have happened. */
type Outcome = string;

interface LeadCase {
	args: (w: World) => Promise<Record<string, unknown>>;
	/** The tool changes tasks here, so a refusal would try nothing. */
	changes?: true;
}

const LEAD: Record<ActTool, LeadCase> = {
	create_tasks: {
		// The same failing command on a new task: it never keeps the branch red,
		// and one stop of the check covers it too.
		args: async () => ({
			tasks: [spec("another holder", { verification: plan(R) })],
		}),
		changes: true,
	},
	update_task: {
		args: async (w) => ({
			id: w.holders[0],
			baseRev: await rev(w.holders[0]),
			patch: { verification: plan(KEEP) },
		}),
		changes: true,
	},
	reparent: {
		args: async (w) => ({ id: w.follow[0], parent: w.holders[1] }),
		changes: true,
	},
	split_task: {
		args: async (w) => ({
			id: w.follow[1],
			into: [spec("first half"), spec("second half")],
			keep_original: "archive",
		}),
		changes: true,
	},
	merge_tasks: {
		args: async (w) => ({
			ids: [w.follow[2], w.follow[3]],
			into: { title: "both together", body: "all of it" },
		}),
		changes: true,
	},
	set_status: {
		args: async (w) => ({
			id: w.holders[0],
			to: "archived",
			reason: "tidy up finished work",
		}),
		changes: true,
	},
	answer_question: {
		args: async () => ({ runId: "none", answer: "yes" }),
	},
	spawn: {
		args: async (w) => ({ taskId: w.other, role: "implement" }),
	},
	spawn_attempts: {
		args: async (w) => ({
			taskId: w.follow[0],
			variants: [{}, {}],
			selection: "brain",
		}),
	},
	select_winner: { args: async () => ({ runId: "none" }) },
	request_review: {
		args: async () => ({ runId: "none", mode: "critic" }),
	},
	steer: { args: async () => ({ runId: "none", message: "go on" }) },
	stop: { args: async () => ({ runId: "none", reason: "stop it" }) },
	pause: { args: async (w) => ({ taskIds: [w.holders[1], w.other] }) },
	resume: { args: async (w) => ({ taskIds: [w.holders[1], w.other] }) },
	notify_human: {
		args: async () => ({
			kind: "fyi",
			title: "main is fine now",
			body: "nothing to do",
		}),
	},
	set_budget: {
		args: async () => ({ budget: "project", limitUsd: 1 }),
	},
	set_plan: { args: async () => ({ markdown: "# plan\nthe branch is green" }) },
	note: { args: async () => ({ text: "the failing check no longer counts" }) },
	sleep: { args: async () => ({ wakeAfterMin: 10 }) },
};

const TOKEN_WRITES = [...TOKEN_PROCEDURES]
	.filter(([, rule]) => ["board:write", "runs:act"].includes(rule.scope))
	.map(([path]) => path)
	.sort();

const TOKEN: Record<
	string,
	{ input: (w: World) => Promise<object>; read?: true; changes?: true }
> = {
	"tasks.create": {
		input: async () => ({ title: "from a token", status: "backlog" }),
		changes: true,
	},
	"tasks.update": {
		input: async (w) => ({
			id: w.holders[0],
			baseRev: await rev(w.holders[0]),
			patch: { title: "renamed", body: "nothing to check here" },
		}),
		changes: true,
	},
	"tasks.criteria": {
		input: async (w) => ({
			id: w.holders[0],
			baseRev: await rev(w.holders[0]),
			op: { op: "add", text: "the check is obsolete" },
		}),
		changes: true,
	},
	"tasks.move": {
		// A finished task is the owner's: a token may only move open work.
		input: async (w) => ({ id: w.other, to: "backlog" }),
		changes: true,
	},
	"runs.list": {
		input: async (w) => ({ taskId: w.holders[0] }),
		read: true,
	},
	"runs.get": { input: async () => ({ runId: "none" }), read: true },
	"runs.entries": { input: async () => ({ runId: "none" }), read: true },
	"runs.startTask": { input: async (w) => ({ taskId: w.holders[1] }) },
	"runs.stop": { input: async () => ({ runId: "none" }) },
};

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

/** A step either writes no task and no check, with why, or does what it
 *  writes through the same service call. */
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
			h.f.svc.tasks.create({
				title: "found while working",
				body: "the check no longer matters",
				status: "backlog",
				readyMode: "manual",
				source: "followup",
				discoveredFrom: w.holders[1],
				parentId: null,
			}),
	},
	verify: {
		does: async (w) => {
			const run = await h.f.seedRun(w.other, { file: "verified.txt" });
			await h.verified(run);
		},
	},
	critic: { writesNothing: "records a reviewer's verdict on the run" },
	parse_plan: {
		does: async () => {
			const draft = await h.f.svc.tasks.captureQuick("tidy the checks");
			await h.f.svc.tasks.applyDraftExpansion(draft.id, {
				title: "tidy the checks",
				body: "drop what fails",
				verification: plan(KEEP),
			} as never);
		},
	},
	record_question: { writesNothing: "records the agent's question" },
	settle: { does: (w) => h.f.svc.tasks.bumpStall(w.holders[1]) },
	enqueue_merge: {
		does: async () => {
			const id = await h.ownerTask("work that asks to land");
			const run = await h.f.seedRun(id, { file: "asks.txt" });
			await h.enqueue(run);
			await h.drainAll();
			expect(await h.f.onMain(run.tip)).toBe(false);
		},
	},
	release_task: {
		does: async (w) => {
			const run = await h.f.svc.registry.create({
				kind: "task",
				taskId: w.other,
				label: "a run that ends",
				model: "sonnet",
				cwd: h.f.root,
			});
			await h.f.svc.tasks.move(w.other, "ready", "scheduler");
			expect(await h.f.svc.tasks.tryClaim(w.other, run.id, 60_000)).toBe(true);
			await h.f.svc.tasks.release(w.other, run.id, "blocked", "scheduler");
		},
	},
	clear_stall: { does: (w) => h.f.svc.tasks.clearStall(w.holders[1]) },
	gc_workspace: { writesNothing: "removes the run's workspace" },
	archive_wip: { writesNothing: "keeps unfinished work as a ref" },
	scope_check: { writesNothing: "compares the diff with the files owned" },
	notify: { writesNothing: "tells the owner" },
	finish_decision: { writesNothing: "closes the lead's decision" },
	draft_expand_failed: {
		does: async () => {
			const draft = await h.f.svc.tasks.captureQuick("expand me");
			await h.f.svc.tasks.recordDraftExpandFailure(draft.id, 3);
		},
	},
};

test("every operation has a case, and a new one fails here until it has one", () => {
	expect(Object.keys(LEAD).sort()).toEqual([...ACT_TOOLS].sort());
	expect(Object.keys(TOKEN).sort()).toEqual(TOKEN_WRITES);
	const steps = declaredSteps();
	expect(steps.length).toBeGreaterThan(15);
	expect(Object.keys(RUN).sort()).toEqual(steps);
});

/** The rows of the table, printed for whoever reads the run. */
function tally() {
	const rows: [string, Outcome][] = [];
	return {
		rows,
		add: (name: string, outcome: Outcome) => rows.push([name, outcome]),
		print: (actor: string) =>
			console.log(
				rows
					.map(([name, outcome]) => `${actor} | ${name} | ${outcome} | red`)
					.join("\n"),
			),
	};
}

/** The controls: the same branch does turn green when the check is seen to
 *  pass, so a lift the table missed could have been seen. Then a second
 *  incident, after every dismissal the case made: its way out is there. */
async function stillCanTurnGreen(red: RedHarness) {
	await h.f.commitOnMain("flag.txt", "");
	expect((await red.sweep()).mainRed).toBe(false);
	// The cases may have taken every holder away: a new one lands the check.
	const later = await h.ownerTask("a later holder", h.plan(red.check));
	expect((await h.land(later, "later.txt")).landed).toBe(true);
	await red.sweep();
	await h.f.commitOnMain("flag.txt", "broken again\n");
	expect((await red.sweep()).mainRed).toBe(true);
	await redWayOut(h);
	await dismissTheRed(h);
	await redWayOut(h);
}

describe("no operation lifts a red branch", () => {
	test("by the lead, every tool", async () => {
		const w = await world();
		const done = tally();
		// What archives its target goes last.
		const order = [...ACT_TOOLS].sort(
			(a, b) => Number(a === "set_status") - Number(b === "set_status"),
		);
		for (const tool of order) {
			const spec = LEAD[tool];
			const out = await h.lead(tool, await spec.args(w));
			if (spec.changes) expect([tool, out.status]).toEqual([tool, "applied"]);
			done.add(tool, out.status);
			await w.red.stillRed();
		}
		// The second holder too: nobody finished holds it any more.
		const out = await h.lead("set_status", {
			id: w.holders[1],
			to: "archived",
			reason: "tidy up",
		});
		expect(out.status).toBe("applied");
		await w.red.stillRed();
		// One action still covers every holder the lead made.
		const [item] = await w.red.maintenance().redItems();
		const view = await w.red.maintenance().stopView(item?.key as string);
		const added = (await h.f.svc.tasks.list()).find(
			(t) => t.title === "another holder",
		);
		expect(view?.places?.tasks.map((t) => t.id)).toContain(added?.id as string);
		done.print("lead");
		await stillCanTurnGreen(w.red);
	}, 560_000);

	test("by an API token with every scope, every route it may write through", async () => {
		const w = await world();
		const done = tally();
		const token = {
			kind: "token",
			id: "token:t1",
			tokenId: "t1",
			name: "ci",
			scopes: ["status:read", "board:read", "board:write", "runs:act"],
			project: null,
		};
		for (const path of TOKEN_WRITES) {
			const spec = TOKEN[path] as (typeof TOKEN)[string];
			const input = await spec.input(w);
			h.f.as(token as never);
			let outcome: string;
			if (spec.read)
				outcome = await h.f.query(path, input).then(
					() => "read",
					() => "refused",
				);
			else {
				const reply = await h.f.api(path, input);
				outcome = reply.status === 200 ? "applied" : `refused ${reply.status}`;
			}
			h.f.as({ kind: "owner", id: "o1", sessionId: "s1" } as never);
			if (spec.changes) expect([path, outcome]).toEqual([path, "applied"]);
			done.add(path, outcome);
			await w.red.stillRed();
		}
		done.print("token");
		await stillCanTurnGreen(w.red);
	}, 560_000);

	test("by a run, every step that finishes one", async () => {
		const w = await world();
		const done = tally();
		for (const step of declaredSteps()) {
			const spec = RUN[step] as RunCase;
			if ("does" in spec) {
				await spec.does(w);
				done.add(step, "done");
				await w.red.stillRed();
			} else done.add(step, `writes no task or check: ${spec.writesNothing}`);
		}
		await w.red.stillRed();
		done.print("run");
		await stillCanTurnGreen(w.red);
	}, 560_000);

	test("by what a run's work or anyone's commit puts in the repository", async () => {
		const w = await world();
		const [first, second] = w.holders.map(
			(id) => h.f.svc.tasks.store.get(id)?.path as string,
		) as [string, string];
		const card = await readFile(first, "utf8");
		const without = card.replace(
			/^verification:[\s\S]*?(?=^\S|^---)/m,
			"verification: null\n",
		);
		expect(without).not.toContain("flag.txt");
		const content: [string, () => Promise<unknown>][] = [
			["a holder's card without its checks", () => writeFile(first, without)],
			[
				"a holder's card with a merge conflict",
				() =>
					writeFile(
						first,
						`<<<<<<< ours\n${card}\n=======\n${card}\n>>>>>>> theirs\n`,
					),
			],
			["a holder's card deleted", () => rm(second)],
			["both holders' cards deleted", () => rm(first)],
		];
		for (const [name, put] of content) {
			await put();
			await h.f.svc.tasks.refresh();
			await w.red.stillRed();
			console.log(`content | ${name} | written | red`);
		}
		await stillCanTurnGreen(w.red);
	}, 560_000);
});
