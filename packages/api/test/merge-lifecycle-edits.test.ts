import { afterEach, describe, expect, test } from "bun:test";
import { utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { git, gitOk } from "@mfw/daemon/git";
import { PLAIN } from "../../daemon/src/lead/plain-errors.ts";
import { causeOfSentence } from "../../daemon/src/merge-approval.ts";
import { pauseAt } from "./merge-lifecycle-faults.ts";
import {
	type LifecycleFixture,
	lifecycleFixture,
	type SeededRun,
} from "./merge-lifecycle-fixture.ts";

/**
 * An approval covers what the task asked for when it was given. A change to the
 * title, the description, the spec or the acceptance criteria by anyone but
 * the owner withdraws it; the owner's own edits, and changes that alter none
 * of those, keep it. Whatever happens, only the approved commit ever lands.
 */

let f: LifecycleFixture;
afterEach(async () => {
	await f?.cleanup();
});

const CRITERION = "the file is added";

const approve = (id: string) => f.approve(id);

const asOwner = () => f.as({ kind: "owner", id: "o1", sessionId: "s1" });
const asToken = () =>
	f.as({
		kind: "token",
		id: "token:t1",
		tokenId: "t1",
		name: "ci",
		scopes: ["board:write", "runs:act"],
		project: null,
		projectRef: null,
	});

/** A card with a title, a description, a spec and one criterion, approved and
 *  held by a red main. */
async function approvedAndWaiting(): Promise<SeededRun> {
	const run = await f.seedReview();
	await f.svc.tasks.edit(run.taskId, {
		body: "Add the file.",
		criteria: [{ text: CRITERION, checked: false }],
	});
	await f.svc.tasks.setSpec(run.taskId, "The spec as approved.\n");
	await f.setMainRed(true);
	await approve(run.taskId);
	return run;
}

const rev = (id: string) =>
	f.svc.tasks.store.get(id)?.file.frontmatter.rev as number;
const criterionId = async (id: string) =>
	(await f.svc.tasks.get(id))?.criteria[0]?.id as string;

type Change = (id: string) => Promise<unknown>;

/** Every substantive change, by the owner in the app. */
const OWNER: [string, Change][] = [
	["title", (id) => f.ok("tasks.update", { id, patch: { title: "new" } })],
	[
		"description",
		(id) => f.ok("tasks.update", { id, patch: { body: "More detail." } }),
	],
	[
		"spec",
		(id) => f.ok("tasks.setSpec", { id, body: "The spec, rewritten.\n" }),
	],
	[
		"criteria list",
		(id) =>
			f.ok("tasks.update", {
				id,
				patch: { criteria: [{ text: "something else", checked: false }] },
			}),
	],
	[
		"a criterion added",
		(id) => f.ok("tasks.criteria", { id, op: { op: "add", text: "one more" } }),
	],
	[
		"a criterion reworded",
		async (id) =>
			f.ok("tasks.criteria", {
				id,
				op: { op: "edit", selector: await criterionId(id), text: "reworded" },
			}),
	],
	[
		"a criterion removed",
		async (id) =>
			f.ok("tasks.criteria", {
				id,
				op: { op: "remove", selector: await criterionId(id) },
			}),
	],
	[
		"a criterion ticked",
		async (id) =>
			f.ok("tasks.criteria", {
				id,
				op: { op: "toggle", selector: await criterionId(id) },
			}),
	],
];

const childOf = (parentId: string) => ({
	title: "child",
	status: "backlog" as const,
	parentId,
});

/** The owner's other changes of what a task asks for: its checks, its kind and
 *  its children. */
const OWNER_SHAPE: [string, Change][] = [
	[
		"checks",
		(id) =>
			f.ok("tasks.update", {
				id,
				patch: {
					verification: {
						verifier: "deterministic",
						checks: [{ diff_against_base: true }],
					},
				},
			}),
	],
	["kind", (id) => f.ok("tasks.update", { id, patch: { type: "spike" } })],
	["a child created", (id) => f.svc.tasks.create(childOf(id), { by: "owner" })],
	[
		"a task moved under it",
		async (id) => {
			const other = await f.svc.tasks.create({
				title: "other",
				status: "backlog",
			});
			await f.svc.tasks.reparentByHuman(other.id, id, { decisionId: 7 });
		},
	],
];

const brainEdit = async (
	id: string,
	patch: Parameters<LifecycleFixture["svc"]["tasks"]["editByBrain"]>[1],
) =>
	f.svc.tasks.editByBrain(id, patch, {
		baseRev: rev(id),
		actionId: "a1",
	});

/** What a token's edit route writes: refused while the approval waits, so the
 *  withdrawal of one written all the same is tried at the service. */
const token = { id: "t1", mayDispatch: true };
const tokenWrite = (id: string, patch: { title?: string; body?: string }) =>
	f.svc.tasks.edit(id, patch, { source: "api", token });
const tokenOp = async (
	id: string,
	op: Parameters<LifecycleFixture["svc"]["tasks"]["editCriteria"]>[1],
) => f.svc.tasks.editCriteria(id, op, { source: "api", token });

/** Every way someone else can make one, and the actor the history names. */
const OTHERS: [string, string, Change][] = [
	[
		"an API token: title",
		"an API token",
		(id) => tokenWrite(id, { title: "new" }),
	],
	[
		"an API token: description",
		"an API token",
		(id) => tokenWrite(id, { body: "More detail." }),
	],
	[
		"an API token: a criterion added",
		"an API token",
		(id) => tokenOp(id, { op: "add", text: "one more" }),
	],
	[
		"an API token: a criterion reworded",
		"an API token",
		async (id) =>
			tokenOp(id, {
				op: "edit",
				selector: await criterionId(id),
				text: "reworded",
			}),
	],
	[
		"an API token: a criterion removed",
		"an API token",
		async (id) =>
			tokenOp(id, { op: "remove", selector: await criterionId(id) }),
	],
	[
		"an API token: a criterion ticked",
		"an API token",
		async (id) =>
			tokenOp(id, { op: "toggle", selector: await criterionId(id) }),
	],
	[
		"the lead: title",
		"the lead",
		(id) => brainEdit(id, { title: "the lead's title" }),
	],
	[
		"the lead: description",
		"the lead",
		(id) => brainEdit(id, { body: "the lead's text" }),
	],
	[
		"the lead: criteria",
		"the lead",
		(id) =>
			brainEdit(id, { criteria: [{ text: "the lead's", checked: false }] }),
	],
	[
		"the lead: spec",
		"the lead",
		(id) => f.svc.tasks.setSpec(id, "the lead's spec\n", undefined, "lead"),
	],
	// A caller that names no author is not the owner.
	[
		"an unnamed caller: title",
		"someone other than you",
		(id) => f.svc.tasks.edit(id, { title: "who did this" }),
	],
	[
		"an unnamed caller: spec",
		"someone other than you",
		(id) => f.svc.tasks.setSpec(id, "who did this\n"),
	],
	[
		"the lead: checks",
		"the lead",
		(id) =>
			brainEdit(id, {
				verification: {
					verifier: "deterministic",
					checks: [{ diff_against_base: true }],
				},
			}),
	],
	["the lead: kind", "the lead", (id) => brainEdit(id, { type: "spike" })],
	[
		"the lead: a child created",
		"the lead",
		(id) => f.svc.tasks.createBatch([childOf(id)], { actionId: "c1" }),
	],
	[
		"the lead: a task moved under it",
		"the lead",
		async (id) => {
			const other = await f.svc.tasks.create({
				title: "other",
				status: "backlog",
			});
			await f.svc.tasks.reparentByBrain(other.id, id, { actionId: "r1" });
		},
	],
	[
		"the lead: a split that keeps it an epic",
		"the lead",
		(id) =>
			f.svc.tasks.splitByBrain(
				id,
				[{ title: "half", type: "implementation", size: "s" }],
				"epic",
				{ actionId: "s1" },
			),
	],
	[
		"an unnamed caller: a child created",
		"someone other than you",
		(id) => f.svc.tasks.create(childOf(id)),
	],
];

const withdrawnSentence = (actor: string) =>
	`Approval withdrawn because the task was changed by ${actor}. Approve again to land it.`;

async function expectLands(run: SeededRun) {
	await f.setMainRed(false);
	await f.drain();
	expect((await f.job(run.runId))?.error ?? null).toBeNull();
	expect(await f.onMain(run.tip)).toBe(true);
	expect(await f.status(run.taskId)).toBe("done");
}

async function expectNothingLands(run: SeededRun) {
	await f.setMainRed(false);
	const head = await f.mainHead();
	await f.drain();
	await f.svc.mergeQueue.retryParked();
	await f.drain();
	expect(await f.mainHead()).toBe(head);
	expect(await f.onMain(run.tip)).toBe(false);
}

describe("the owner's own edits keep the approval", () => {
	test.each([...OWNER, ...OWNER_SHAPE])(
		"%s",
		async (_field, change) => {
			f = await lifecycleFixture();
			const run = await approvedAndWaiting();
			await change(run.taskId);
			await f.svc.tasks.refresh();
			expect((await f.job(run.runId))?.state).toBe("queued");
			await expectLands(run);
		},
		60_000,
	);
});

describe("a token's edit over the API is refused while the approval waits", () => {
	test.each(
		OWNER.filter(([field]) => field !== "spec" && field !== "criteria list"),
	)(
		"%s",
		async (_field, change) => {
			f = await lifecycleFixture();
			const run = await approvedAndWaiting();
			asToken();
			await expect(change(run.taskId)).rejects.toThrow(
				PLAIN.ownersDecisionToken,
			);
			asOwner();
			expect((await f.job(run.runId))?.state).toBe("queued");
			await expectLands(run);
		},
		60_000,
	);
});

describe("anyone else's edit withdraws the approval", () => {
	test.each(OTHERS)(
		"%s",
		async (_name, actor, change) => {
			f = await lifecycleFixture();
			const run = await approvedAndWaiting();
			await change(run.taskId);
			// At once, before any scan or tick.
			const job = await f.job(run.runId);
			expect(job?.state).toBe("cancelled");
			expect(job?.error).toBe(withdrawnSentence(actor));
			const [event] = await f.eventsOfType("merge.cancelled");
			expect(event?.payload.reason).toBe(withdrawnSentence(actor));
			expect(await f.status(run.taskId)).toBe("review");
			await expectNothingLands(run);
			// Approving again is a new approval of the card as it is now.
			await approve(run.taskId);
			await expectLands(run);
		},
		60_000,
	);

	test("the lead splits an approved epic and files the parts elsewhere: nothing on its card changes", async () => {
		f = await lifecycleFixture();
		const run = await f.seedReview();
		await f.svc.tasks.edit(run.taskId, { type: "epic" });
		const elsewhere = await f.svc.tasks.create({
			title: "elsewhere",
			type: "epic",
			status: "backlog",
		});
		await f.setMainRed(true);
		await approve(run.taskId);
		await f.svc.tasks.splitByBrain(
			run.taskId,
			[
				{
					title: "half",
					type: "implementation",
					size: "s",
					parentId: elsewhere.id,
				},
			],
			"epic",
			{ actionId: "s2" },
		);
		const job = await f.job(run.runId);
		expect([job?.state, job?.error]).toEqual([
			"cancelled",
			withdrawnSentence("the lead"),
		]);
		await expectNothingLands(run);
	}, 60_000);

	test("an owner edit afterwards does not bring it back", async () => {
		f = await lifecycleFixture();
		const run = await approvedAndWaiting();
		await brainEdit(run.taskId, { title: "the lead's title" });
		await f.ok("tasks.update", {
			id: run.taskId,
			patch: { title: "the owner's title" },
		});
		expect((await f.job(run.runId))?.state).toBe("cancelled");
		await expectNothingLands(run);
	}, 60_000);

	test("the spec file edited by hand is not blessed by a later owner edit", async () => {
		f = await lifecycleFixture();
		const run = await approvedAndWaiting();
		const path = f.svc.tasks.store.get(run.taskId)?.path as string;
		await writeFile(join(dirname(path), "spec.md"), "typed by hand\n");
		await f.ok("tasks.update", { id: run.taskId, patch: { title: "mine" } });
		await expectNothingLands(run);
		expect(causeOfSentence((await f.job(run.runId))?.error)).toBe(
			"card_changed",
		);
	}, 60_000);

	test("the spec file edited by hand while the daemon is down", async () => {
		f = await lifecycleFixture();
		const run = await approvedAndWaiting();
		const path = f.svc.tasks.store.get(run.taskId)?.path as string;
		await f.restart(() =>
			writeFile(join(dirname(path), "spec.md"), "typed by hand\n"),
		);
		await expectNothingLands(run);
		expect((await f.job(run.runId))?.state).toBe("cancelled");
	}, 60_000);

	test("a write that crashed before it could cancel is caught at landing", async () => {
		f = await lifecycleFixture();
		const run = await approvedAndWaiting();
		const guard = f.svc.mergeQueue;
		const real = guard.contentChanged.bind(guard);
		guard.contentChanged = async () => {};
		await brainEdit(run.taskId, { title: "the lead's title" });
		guard.contentChanged = real;
		await expectNothingLands(run);
		expect((await f.job(run.runId))?.state).toBe("cancelled");
	}, 60_000);
});

describe("changes that alter nothing the approval covers keep it", () => {
	const KEEPS: [string, Change][] = [
		["the lead changes labels", (id) => brainEdit(id, { labels: ["y"] })],
		[
			"the lead changes the priority",
			(id) => brainEdit(id, { priority: "low" }),
		],
		[
			"a token writes the same title again",
			async (id) =>
				tokenWrite(id, { title: (await f.svc.tasks.get(id))?.title }),
		],
		[
			"the claim is taken back and given up",
			async (id) => {
				const run = (await f.svc.registry.list({ taskId: id }))[0];
				await f.svc.tasks.reclaimForRetry(id, run?.id as string);
				await f.svc.tasks.release(id, run?.id as string, "review", "scheduler");
			},
		],
		[
			"the host's reviewer ticks a criterion",
			async (id) =>
				f.svc.tasks.editCriteria(
					id,
					{ op: "set", selector: await criterionId(id), checked: true },
					{ source: "brain", by: "reviewer" },
				),
		],
		[
			"an attachment is added",
			(id) =>
				f.svc.tasks.addAttachment(
					id,
					"note.txt",
					new TextEncoder().encode("n"),
				),
		],
	];

	test.each(KEEPS)(
		"%s",
		async (_name, change) => {
			f = await lifecycleFixture();
			const run = await approvedAndWaiting();
			await change(run.taskId);
			await f.svc.tasks.refresh();
			expect((await f.job(run.runId))?.state).toBe("queued");
			await expectLands(run);
		},
		60_000,
	);

	test("the reviewer's author does not cover a reworded criterion", async () => {
		f = await lifecycleFixture();
		const run = await approvedAndWaiting();
		await f.svc.tasks.editCriteria(
			run.taskId,
			{
				op: "edit",
				selector: await criterionId(run.taskId),
				text: "reworded",
			},
			{ source: "brain", by: "reviewer" },
		);
		await expectNothingLands(run);
	}, 60_000);
});

describe("only the approved commit can ever land", () => {
	/** Another commit on the run's source, made after the approval. */
	const moveSource = async (run: SeededRun): Promise<string> => {
		const ref = `refs/mfw/quarantine/${run.runId}`;
		const tree = await gitOk(["rev-parse", `${run.tip}^{tree}`], f.root);
		const other = await gitOk(
			["commit-tree", tree, "-p", run.tip, "-m", "not approved"],
			f.root,
		);
		await gitOk(["update-ref", ref, other], f.root);
		return other;
	};

	test.each([...OWNER.slice(0, 4)])(
		"after the owner edits the %s",
		async (_field, change) => {
			f = await lifecycleFixture();
			const run = await approvedAndWaiting();
			await change(run.taskId);
			const other = await moveSource(run);
			await f.setMainRed(false);
			await f.drain();
			await f.svc.mergeQueue.retryParked();
			await f.drain();
			expect(
				(
					await git(
						["merge-base", "--is-ancestor", other, "refs/heads/main"],
						f.root,
					)
				).exitCode,
			).toBe(1);
		},
		60_000,
	);
});

describe("while a task's work is landing", () => {
	test("every write to the task is refused, whatever it would change", async () => {
		f = await lifecycleFixture();
		const run = await approvedAndWaiting();
		const other = await f.svc.tasks.create({
			title: "other",
			status: "backlog",
		});
		await f.setMainRed(false);
		const gate = pauseAt(f, "before_ref");
		const landing = f.svc.mergeQueue.tick();
		await gate.reached;
		const card = f.svc.tasks.store.get(run.taskId)?.path as string;
		const before = await Bun.file(card).text();
		for (const patch of [
			{ title: "too late" },
			{ priority: "low" },
			{ labels: ["during"] },
			{ verification: { verifier: "deterministic", checks: [{ run: "x" }] } },
		]) {
			const reply = await f.api("tasks.update", { id: run.taskId, patch });
			expect([reply.status, reply.message]).toEqual([
				409,
				"It's landing right now. Try again in a moment.",
			]);
		}
		const writes: Change[] = [
			(id) => brainEdit(id, { title: "too late" }),
			(id) => brainEdit(id, { labels: ["during"], owns: ["src/**"] }),
			(id) => f.svc.tasks.setSpec(id, "too late\n", undefined, "owner"),
			(id) =>
				f.svc.tasks.addAttachment(id, "a.txt", new TextEncoder().encode("a")),
			(id) => f.svc.tasks.removeAttachment(id, "a.txt"),
			(id) =>
				f.svc.tasks.create(
					{ title: "child", status: "backlog", parentId: id },
					{ by: "owner" },
				),
			(id) =>
				f.svc.tasks.reparentByHuman(other.id, id, {
					decisionId: 1,
				}),
			(id) =>
				f.svc.tasks.splitByBrain(
					id,
					[{ title: "half", type: "implementation", size: "s" }],
					"epic",
					{ actionId: "s1" },
				),
			(id) =>
				f.svc.tasks.mergeByBrain(
					[other.id, id],
					{ title: "merged" },
					{ actionId: "m1" },
				),
			(id) => f.svc.tasks.remove(id, "owner"),
			// Not one of the guarded operations by name: any rewrite of the card.
			(id) =>
				f.svc.tasks.store.update(id, (draft) => {
					draft.frontmatter.labels = ["raw"];
					return ["labels"];
				}),
		];
		for (const write of writes)
			await expect(write(run.taskId)).rejects.toThrow("landing right now");
		expect(await Bun.file(card).text()).toBe(before);
		// A task that is not landing is written as ever.
		await brainEdit(other.id, { labels: ["during"] });
		expect((await f.svc.tasks.list()).map((t) => t.title).sort()).toEqual([
			"do the work",
			"other",
		]);
		gate.release();
		await landing;
		expect(await f.onMain(run.tip)).toBe(true);
		expect(await f.status(run.taskId)).toBe("done");
		expect((await f.svc.tasks.get(run.taskId))?.title).toBe("do the work");
	}, 60_000);
});

describe("approving a job that is already waiting", () => {
	test("renews the seal after a rewrite that changed nothing", async () => {
		f = await lifecycleFixture();
		const run = await approvedAndWaiting();
		const path = f.svc.tasks.store.get(run.taskId)?.path as string;
		const job = await f.job(run.runId);
		const later = new Date(Date.now() + 5_000);
		await utimes(path, later, later);
		const reply = await f.approveReply(run.taskId);
		expect([reply.status, reply.message]).toEqual([200, null]);
		const after = await f.job(run.runId);
		expect([after?.id, after?.state]).toEqual([job?.id as number, "queued"]);
		await expectLands(run);
	}, 60_000);

	test("is idempotent when nothing happened", async () => {
		f = await lifecycleFixture();
		const run = await approvedAndWaiting();
		const job = await f.job(run.runId);
		await approve(run.taskId);
		await approve(run.taskId);
		expect((await f.job(run.runId))?.id).toBe(job?.id as number);
		await expectLands(run);
	}, 60_000);

	test("refuses when the card no longer matches, and withdraws", async () => {
		f = await lifecycleFixture();
		const run = await approvedAndWaiting();
		const path = f.svc.tasks.store.get(run.taskId)?.path as string;
		await writeFile(join(dirname(path), "spec.md"), "typed by hand\n");
		const reply = await f.approveReply(run.taskId);
		expect([reply.status, reply.message]).toEqual([
			409,
			"The task changed after you approved it, so that approval is withdrawn. Check the task, then approve again.",
		]);
		expect((await f.job(run.runId))?.state).toBe("cancelled");
		await expectNothingLands(run);
		await approve(run.taskId);
		await expectLands(run);
	}, 60_000);
});
