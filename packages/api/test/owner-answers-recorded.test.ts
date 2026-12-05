import "../../daemon/test/support/tmux-test-socket.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { brainActions } from "@mfw/db/schema";
import ts from "typescript";
import { ACT_TOOLS } from "../../daemon/src/brain-runtime/actions.ts";
import {
	classifyAction,
	DEFAULT_RIGHTS,
	decide,
} from "../../daemon/src/brain-runtime/decision-rights.ts";
import { PLAIN } from "../../daemon/src/lead/plain-errors.ts";
import {
	CARD_YES,
	isCardKind,
	LANDING_CARD_TOOLS,
} from "../../daemon/src/owner-authority.ts";
import { ownerDecision } from "../../daemon/src/owner-decision.ts";
import {
	type GroupFixture,
	groupFixture,
} from "../../daemon/test/support/group-fixture.ts";
import { OWNER } from "../../daemon/test/support/owner.ts";
import { answeredHostCard, answeredLeadCard } from "./group-pick-fixture.ts";
import {
	calleeOf,
	callsIn,
	cardTools,
	each,
	enclosingFunction,
	enclosingName,
	type Parsed,
	parse,
	routes,
	type Site,
	sites,
	stringConstants,
	tableOf,
	transactionOf,
} from "./owner-answers-scan.ts";

/**
 * THE OWNER'S AUTHORITY OVER A MERGE OR A PICK IS ALWAYS RECORDED. Whatever the
 * owner answers that sends a run to land or picks an attempt is their decision
 * (`owner-decision.ts`), recorded in the transaction that gives the run that
 * authority; what the host lands with no answer of theirs is not. Nothing here
 * is a list of the paths as they are today: the card kinds, the writes that
 * give a run authority and the routes of the API that reach the merge queue
 * are read from the source, and each must say how it is recorded or why it is
 * the host's own. One added without that fails here.
 */

const daemon = parse("{daemon,api}/src/**/*.ts");
const router = parse("api/src/router/*.ts");

/** A function declared in the source, by `file#name`. */
function functionNamed(where: string): ts.Node {
	const [file, name] = where.split("#") as [string, string];
	const found: ts.Node[] = [];
	for (const parsed of daemon)
		if (parsed.file === file)
			each(parsed.source, (node) => {
				if (
					(ts.isMethodDeclaration(node) || ts.isFunctionDeclaration(node)) &&
					node.name?.getText() === name
				)
					found.push(node);
				if (
					ts.isVariableDeclaration(node) &&
					node.name.getText() === name &&
					node.initializer
				)
					found.push(node.initializer);
				if (
					ts.isPropertyAssignment(node) &&
					node.name.getText() === name &&
					(ts.isArrowFunction(node.initializer) ||
						ts.isFunctionExpression(node.initializer))
				)
					found.push(node.initializer);
			});
	if (found.length === 0) throw new Error(`no function ${where}`);
	return found[0] as ts.Node;
}

const callsAny = (node: ts.Node, ...names: string[]) =>
	names.some((name) => callsIn(node, new RegExp(`(^|\\.)${name}$`)).length > 0);

describe("every kind of card says what a yes to it lands", () => {
	test("the kinds are read from where cards are made, and the table has exactly them", () => {
		const { tools, fromActCall, unresolved } = cardTools(
			daemon,
			stringConstants(daemon),
		);
		// Nothing that makes a card is left unread.
		expect(unresolved).toEqual([]);
		expect(fromActCall).toBe(true);
		const kinds = [...new Set([...ACT_TOOLS, ...tools])].sort();
		expect(Object.keys(CARD_YES).sort()).toEqual(kinds);
		// What the table says lands something is named, not assumed.
		expect([...LANDING_CARD_TOOLS].sort()).toEqual([
			"host_executed_merge",
			"select_winner",
		]);
	});

	test("every card is answered in one place, which records what the table says", () => {
		const transition = functionNamed(
			"daemon/src/brain-runtime/actions.ts#transitionHeld",
		);
		expect(callsAny(transition, "landsOnYes")).toBe(true);
		expect(callsAny(transition, "ownerAnswered")).toBe(true);
		// That one place is the only one that moves a card out of `held` to be run.
		const movers = daemon.flatMap(({ file, source }) => {
			const out: string[] = [];
			each(source, (node) => {
				if (
					ts.isCallExpression(node) &&
					/\.update$/.test(calleeOf(node)) &&
					tableOf(node.arguments[0]) === "brainActions" &&
					// `x.update(brainActions).set({ status: next.status, ... })`
					node.parent.parent.getText().includes("status: next.status")
				)
					out.push(`${file}#${enclosingName(node)}`);
			});
			return out;
		});
		expect(movers).toEqual([
			"daemon/src/brain-runtime/actions.ts#transitionHeld",
		]);
	});

	// Why a yes to a review request lands nothing, and so needs no record: the
	// card cannot exist. The lead's rights never hold it, tainted or not.
	test("the card for a review request cannot be held, so its kind lands nothing", () => {
		const rights = decide(
			classifyAction(
				"request_review",
				{ runId: "r", mode: "critic" },
				{} as never,
			),
			["agent", "external"],
			DEFAULT_RIGHTS,
		);
		expect(rights.right).not.toBe("ask_first");
		expect(CARD_YES.request_review({ args: {}, effects: null })).toBeNull();
	});
});

let f: GroupFixture;
afterEach(async () => {
	await f?.cleanup();
});

describe("a card whose kind is not in the table", () => {
	test("cannot be said yes to, and can still be declined", async () => {
		f = await groupFixture();
		expect(isCardKind("brand_new_card")).toBe(false);
		const id = "01CARDOFANEWKIND0000000000";
		await f.svc.handle.withTx((tx) =>
			tx.insert(brainActions).values({
				id,
				idemKey: `new:${id}`,
				sessionId: "x",
				turnRunId: "x",
				tool: "brand_new_card",
				args: { runId: "r" },
				status: "held",
				effects: {},
				createdAt: new Date(),
			}),
		);
		const answer = (approve: boolean) =>
			f.svc.brainRuntime.actions.resolveHeld({
				by: OWNER,
				actionId: id,
				approve,
			});
		await expect(answer(true)).rejects.toThrow(PLAIN.cardUnknown);
		expect((await answer(false)).status).toBe("rejected");
	}, 100_000);
});

const WORLDS: Record<string, (f: GroupFixture) => Promise<{ taskId: string }>> =
	{
		host_executed_merge: answeredHostCard,
		select_winner: answeredLeadCard,
	};

describe("every kind of card whose yes lands work is answered yes, for real, here", () => {
	test("one world for each, read from the table", () => {
		expect(Object.keys(WORLDS).sort()).toEqual([...LANDING_CARD_TOOLS].sort());
	});

	test.each(Object.entries(WORLDS))(
		"%s: the owner's decision exists the moment the card moves",
		async (tool, make) => {
			f = await groupFixture();
			const p = await make(f);
			const held = await ownerDecision(f.svc.handle.db, p.taskId);
			expect([tool, held?.ended]).toEqual([tool, null]);
			expect(held?.runId).toBeTruthy();
		},
		150_000,
	);
});

/** What each write of authority is, and how it is recorded; see the file's head. */
type How =
	/** The same transaction records it (`ownerAnswered`, or its parts). */
	| { here: true }
	/** A caller records it, in the same function that makes the call. */
	| { caller: string }
	/** Not the owner's answer. `alsoCalls`: where the owner's is, in the same function. */
	| { host: string; alsoCalls?: string };

const SITES: Record<string, How> = {
	"daemon/src/brain-runtime/actions.ts#transitionHeld: writes a host approval":
		{ here: true },
	"daemon/src/brain-runtime/executor.ts#applySelectWinner: names a winner": {
		host: "the lead's own pick (actor brain); the owner's goes through ownerAnswered, in this function",
		alsoCalls: "ownerAnswered",
	},
	"daemon/src/brain-runtime/executor.ts#adoptApproved: names a winner": {
		host: "the host takes the attempt whose job already exists as the pick: no answer of anyone's is recorded or made",
	},
	"daemon/src/group-pick.ts#pickByApproval: names a winner": {
		caller: "daemon/src/owner-decision.ts#ownerAnswered",
	},
	"daemon/src/merge-gate.ts#applyHostMergeDecision: writes a host approval": {
		caller: "daemon/src/brain-runtime/actions.ts#transitionHeld",
	},
	"daemon/src/merge-gate.ts#applyHostMergeDecision: releases a job": {
		caller: "daemon/src/brain-runtime/actions.ts#transitionHeld",
	},
	"daemon/src/merge-queue.ts#insert: makes a job": { here: true },
	"daemon/src/merge-queue.ts#insert: writes an approval": { here: true },
	"daemon/src/merge-queue.ts#insert: writes a host approval": { here: true },
	"daemon/src/merge-queue.ts#renewApproval: writes an approval": { here: true },
	"daemon/src/merge-queue.ts#setState: releases a job": { here: true },
	"daemon/src/merge-queue.ts#ownerStopsCheck: writes an approval": {
		host: "the owner takes a check away from an approval: it lets less through, and sends nothing to land",
	},
	"daemon/src/merge-queue.ts#contentChanged: writes an approval": {
		host: "seals an approval to what the task asks now: its authority is as it was",
	},
	"daemon/src/merge-queue.ts#followSavedChecks: writes an approval": {
		host: "keeps an approval on the checks that are saved: its authority is as it was",
	},
	"daemon/src/merge-queue.ts#unattendedPass: writes an approval": {
		host: "keeps a landing nobody clicked on the checks it ran: it has no owner's answer behind it",
	},
	"daemon/src/merge-queue.ts#backToQueue: releases a job": {
		host: "the host's own retries of parked jobs and its requeue of what a restart left in flight",
	},
	"daemon/src/owner-decision.ts#adoptOwnerDecisions: names a winner": {
		here: true,
	},
	"daemon/src/owner-decision.ts#ownerAnswered: names a winner": {
		host: "the recorder itself: it picks and records in the one transaction it is given",
		alsoCalls: "recordDecision",
	},
};

describe("every write that gives a run the owner's authority is recorded", () => {
	const found = sites(daemon);
	const keys = [...new Set(found.map((s) => s.key))].sort();

	test("the writes are read from the source, and each has a line here", () => {
		expect(keys).toEqual(Object.keys(SITES).sort());
	});

	const recordsIn = (node: ts.Node) =>
		callsAny(node, "ownerAnswered", "recordDecision");

	test.each(keys)("%s", (key) => {
		const how = SITES[key] as How;
		const site = found.find((s) => s.key === key) as Site;
		if ("here" in how) {
			// In the transaction that makes the write, not merely near it.
			const tx = transactionOf(site.node);
			expect(tx).not.toBeNull();
			expect(recordsIn(tx as ts.Node)).toBe(true);
		} else if ("caller" in how) {
			const caller = functionNamed(how.caller);
			expect(recordsIn(caller)).toBe(true);
			expect(callsAny(caller, site.fn)).toBe(true);
		} else {
			expect(how.host.length).toBeGreaterThan(20);
			if (how.alsoCalls) {
				const fn = enclosingFunction(site.node);
				expect(fn).not.toBeNull();
				expect(callsAny(fn as ts.Node, how.alsoCalls)).toBe(true);
			}
		}
	});
});

type Route =
	/** The call is the owner's answer: what in the source shows it is recorded. */
	| { call: string }
	| { through: string; calls: string[] }
	/** It sends nothing to land. */
	| { lands: string };

const ROUTES: Record<string, Route> = {
	"router/tasks.ts: approve -> mergeQueue.enqueue": {
		call: 'ownerApproved: "review"',
	},
	"router/groups.ts: selectWinner -> brainRuntime.actions.selectWinnerAsHuman":
		{
			through: "daemon/src/brain-runtime/actions.ts#selectWinnerAsHuman",
			calls: ["applySelectWinner"],
		},
	"router/brain.ts: resolveDecision -> brainRuntime.actions.resolveHeld": {
		through: "daemon/src/brain-runtime/actions.ts#transitionHeld",
		calls: ["landsOnYes", "ownerAnswered"],
	},
	"router/review.ts: mergeJob.retry -> mergeQueue.retry": {
		call: "byOwner: true",
	},
	"router/review.ts: mergeJob.abandon -> mergeQueue.abandon": {
		lands: "gives the job up: it ends what was waiting",
	},
	"router/review.ts: mergeJob.sendToReady -> mergeQueue.sendToReady": {
		lands: "abandons the job and sends the task back to be redone",
	},
	"router/brain.ts: act -> brainRuntime.actions.act": {
		lands:
			"a call of the lead's own: it takes no actor, so it can carry no owner's authority",
	},
	"router/groups.ts: addAttempt -> brainRuntime.actions.addAttemptAsHuman": {
		lands: "starts another attempt: nothing that exists yet is sent to land",
	},
	"router/holds.ts: pause -> brainRuntime.actions.holdAsHuman": {
		lands: "holds tasks back, so that none of them is dispatched",
	},
	"router/holds.ts: resume -> brainRuntime.actions.holdAsHuman": {
		lands: "lets tasks be dispatched again; it releases no merge",
	},
	"router/system.ts: addProject -> mergeQueue.ownerAcceptsProjectChecks": {
		lands:
			"accepts the project's checks as they are: what is queued runs them, and no run is named",
	},
};

describe("every route of the API that reaches the merge queue or the lead's actions", () => {
	const found = routes(router);
	const keys = [...new Set(found.map((r) => r.key))].sort();

	test("is read from the routers, and each has a line here", () => {
		expect(keys).toEqual(Object.keys(ROUTES).sort());
	});

	test.each(keys)("%s", (key) => {
		const how = ROUTES[key] as Route;
		if ("call" in how)
			for (const route of found.filter((r) => r.key === key))
				expect(route.call.getText()).toContain(how.call);
		else if ("through" in how)
			expect(callsAny(functionNamed(how.through), ...how.calls)).toBe(true);
		else expect(how.lands.length).toBeGreaterThan(20);
	});
});

/** Source text the scan reads as it reads a file. */
const written = (code: string): Parsed[] => [
	{
		file: "written.ts",
		source: ts.createSourceFile(
			"written.ts",
			code,
			ts.ScriptTarget.Latest,
			true,
		),
	},
];

const kindsIn = (code: string) => sites(written(code)).map((s) => s.kind);

describe("the scan follows simple aliases", () => {
	const release = '.set({ state: "queued" })';
	test.each([
		[
			"a table under another name",
			`async function f(tx) { const jobs = mergeJobs; await tx.update(jobs)${release}; }`,
			["releases a job"],
		],
		[
			"a table named through its module, in two steps",
			"async function f(tx) { const a = schema.mergeJobs; const b = a; await tx.insert(b).values(row); }",
			["makes a job"],
		],
		[
			"a table imported under another name",
			'import { mergeJobs as queue } from "@mfw/db/schema"; async function f(tx) { await tx.insert(queue).values(row); }',
			["makes a job"],
		],
		[
			"a table taken apart from its module",
			"const { mergeJobs: lined } = schema; async function f(tx) { await tx.insert(lined).values(row); }",
			["makes a job"],
		],
		[
			"the write's own method held in a name",
			`async function f(tx) { const change = tx.update.bind(tx); await change(mergeJobs)${release}; }`,
			["releases a job"],
		],
		[
			"a half-built write held in a name",
			`async function f(tx) { const change = tx.update(mergeJobs); await change${release}; }`,
			["releases a job"],
		],
		[
			"a recording function under another name",
			"async function f(tx) { const write = writeApproval; await write(tx, record); const host = recordHostMergeApproval; await host(tx, run); }",
			["writes an approval", "writes a host approval"],
		],
		[
			"the method that names a winner",
			"async function f() { const pick = this.deps.registry.setGroup.bind(this.deps.registry); await pick(id, { winnerRunId: run }); }",
			["names a winner"],
		],
		[
			"the pick function, imported under another name",
			'import { pickByApproval as choose } from "./group-pick.ts"; const g = async (tx) => choose(tx, run);',
			["names a winner"],
		],
		[
			"a state value held to its type",
			'async function f(tx) { await tx.update(mergeJobs).set({ state: "queued" as const }); await tx.update(mergeJobs).set({ state: "queued" satisfies State }); await tx.update(mergeJobs).set({ state: <const>"queued" }); }',
			["releases a job", "releases a job", "releases a job"],
		],
		[
			"a quoted or bracketed key",
			'async function f(tx) { await tx.update(mergeJobs).set({ "state": "queued" }); await tx.update(mergeJobs).set({ ["state"]: next }); await registry.setGroup(id, { "winnerRunId": run }); }',
			["releases a job", "releases a job", "names a winner"],
		],
		[
			"a table held to a type the old way",
			"async function f(tx) { const jobs = <any>mergeJobs; await tx.insert(jobs).values(row); }",
			["makes a job"],
		],
		[
			"another state, however it is written, releases nothing",
			'async function f(tx) { await tx.update(mergeJobs).set({ state: "parked" as const }); await tx.update(mergeJobs).set({ "state": ("held") }); await registry.setGroup(id, { winnerRunId: null as string | null }); }',
			[],
		],
	] as const)("%s", (_name, code, kinds) => {
		expect(kindsIn(code)).toEqual([...kinds]);
	});

	test("a name is looked up where it is used: another thing of the same name is not it", () => {
		expect(
			kindsIn(`const jobs = mergeJobs;
			async function a(tx, jobs) { await tx.insert(jobs).values(row); }
			async function b(tx) { const jobs = otherRows; await tx.insert(jobs).values(row); }
			async function c(tx) { const jobs = await tx.select().from(mergeJobs); await tx.insert(jobs).values(row); }`),
		).toEqual([]);
	});

	test("a route that holds the queue in a name, and a card made through one", () => {
		const found = routes(
			written(`export const r = router({ go: p.mutation(async ({ ctx }) => {
				const queue = ctx.svc.mergeQueue;
				await queue.retry(1);
				const { actions: lead } = ctx.svc.brainRuntime;
				await lead.act({});
			}) });`),
		);
		expect(found.map((route) => route.key)).toEqual([
			"written.ts: go -> mergeQueue.retry",
			"written.ts: go -> brainRuntime.actions.act",
		]);
		expect(
			cardTools(
				written(
					'async function f(tx) { const cards = brainActions; await tx.insert(cards).values({ tool: "new_card" }); }',
				),
				new Map(),
			).tools,
		).toEqual(["new_card"]);
	});
});

export type { Parsed };
