import { afterEach, describe, expect, test } from "bun:test";
import { cp, mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { gitOk } from "@mfw/daemon/git";
import { brainActions, engineKv } from "@mfw/db/schema";
import { eq, like } from "drizzle-orm";
import { recordProvenance } from "../../daemon/src/brain-runtime/provenance.ts";
import { PROJECT_BASELINE_KEY } from "../../daemon/src/checks-baseline.ts";
import { openTurn } from "../../daemon/test/support/brain-spawn.ts";
import {
	type LifecycleFixture,
	lifecycleFixture,
} from "./merge-lifecycle-fixture.ts";

/**
 * An approval is remembered: a command the owner approved for the lead is not
 * asked about again, byte for byte; one answer releases every call that waited
 * for it; and it is nothing more than that. After an upgrade the commands on
 * the project's cards are part of the one answer about the project's checks.
 * Real services and the real router; no check is run.
 */

let f: LifecycleFixture;
afterEach(async () => {
	await f?.cleanup();
});

const plan = (...run: string[]) => ({
	verifier: "deterministic" as const,
	checks: run.map((r) => ({ run: r, expect_exit: 0 })),
});

const CMD = "test -f README.md && true";
const OTHER = "test -d . && true";

const start = async (never = false) => {
	f = await lifecycleFixture({
		projectNeverAccepted: never,
		project: { mergeChecks: plan("test -f README.md") },
	});
};

let calls = 0;
/** A call of a lead that has read agent output: the case that asks. */
async function lead(tool: string, args: Record<string, unknown>) {
	if (tool === "create_tasks")
		args.tasks = (args.tasks as object[]).map((c) => ({
			type: "implementation",
			size: "s",
			status: "backlog",
			...c,
		}));
	const turnRunId = await openTurn(f.svc);
	const session = await f.svc.brainRuntime.currentSession();
	await recordProvenance(
		f.svc.handle,
		session?.id as string,
		["agent"],
		Date.now(),
	);
	return (await f.svc.brainRuntime.actions.act({
		turnRunId,
		tool,
		args: { rationale: `reuse ${++calls}`, ...args },
	})) as unknown as {
		actionId: string;
		status: string;
		result?: { ids?: string[] };
	};
}

const create = (title: string, ...run: string[]) =>
	lead("create_tasks", { tasks: [{ title, verification: plan(...run) }] });

const answer = (actionId: string, approve = true) =>
	f.ok("brain.resolveDecision", { actionId, approve }) as Promise<{
		status: string;
	}>;

const action = async (id: string) =>
	(await f.svc.brainRuntime.executor.action(id))?.status;

const note = async (actionId: string) =>
	(await f.svc.inbox.list()).find((i) => i.requestId === actionId)?.card;

const leadCommands = async () =>
	(await f.query("settings.leadCommands", {})) as {
		id: string;
		value: string;
		exit: number;
		via: string;
	}[];

describe("a command the owner approved for the lead", () => {
	test("is shown whole on the card, then asked about once however often it is reused", async () => {
		await start();
		const first = await create("one", CMD);
		expect(first.status).toBe("held");
		const card = await note(first.actionId);
		expect(card?.commands).toEqual([
			{ value: CMD, whole: true, more: 0, exit: 0 },
		]);
		expect(
			card?.options.find((o) => o.id === "approve")?.consequence,
		).toContain(
			"use exactly the commands shown again, expecting the same exit codes, without asking you",
		);
		expect(await leadCommands()).toEqual([]);
		expect((await answer(first.actionId)).status).toBe("applied");
		expect((await leadCommands()).map((c) => [c.value, c.via])).toEqual([
			[CMD, "card"],
		]);
		for (const title of ["two", "three", "four", "five"])
			expect((await create(title, CMD)).status).toBe("applied");
		// Splitting and combining tasks with it asks nothing either.
		const ids = (await create("six", CMD)).result?.ids as string[];
		const split = await lead("split_task", {
			id: ids[0],
			keep_original: "archive",
			into: [
				{
					title: "a",
					type: "implementation",
					size: "s",
					verification: plan(CMD),
				},
				{
					title: "b",
					type: "implementation",
					size: "s",
					verification: plan(CMD),
				},
			],
		});
		expect(split.status).toBe("applied");
	}, 120_000);

	test("a decline records nothing: the next use asks again", async () => {
		await start();
		const first = await create("one", CMD);
		await answer(first.actionId, false);
		expect(await leadCommands()).toEqual([]);
		expect((await create("two", CMD)).status).toBe("held");
	}, 120_000);

	test("one answer releases every call that waited for it, and no other", async () => {
		await start();
		const mine = await f.svc.tasks.create(
			{ title: "the owner's", status: "backlog", body: "as written" },
			{ by: "owner" },
		);
		const one = await create("one", CMD);
		const two = await create("two", CMD);
		const both = await create("three", CMD, OTHER);
		// It also rewrites what the owner asked for: that is another question.
		const rewrite = await lead("update_task", {
			id: mine.id,
			baseRev: (await f.svc.tasks.get(mine.id))?.contentRev,
			patch: { body: "something else", verification: plan(CMD) },
		});
		expect([one, two, both, rewrite].map((c) => c.status)).toEqual([
			"held",
			"held",
			"held",
			"held",
		]);
		await answer(one.actionId);
		expect([
			await action(two.actionId),
			// It names a command nobody approved.
			await action(both.actionId),
			await action(rewrite.actionId),
		]).toEqual(["applied", "held", "held"]);
		expect((await f.svc.tasks.get(mine.id))?.body).toBe("as written");
		expect(
			(await f.svc.tasks.list()).filter((t) => t.title === "two"),
		).toHaveLength(1);
	}, 120_000);

	test("a changed byte is another command", async () => {
		await start();
		await answer((await create("one", CMD)).actionId);
		for (const [i, changed] of [
			`${CMD} `,
			` ${CMD}`,
			`${CMD}\n`,
			CMD.replace("true", "True"),
			CMD.replace(" && ", " &&  "),
		].entries())
			expect([changed, (await create(`other ${i}`, changed)).status]).toEqual([
				changed,
				"held",
			]);
	}, 120_000);

	test("the same command expecting another exit code is another check: asked, shown with its code, kept apart", async () => {
		await start();
		await answer((await create("one", CMD)).actionId);
		const inverted = {
			verifier: "deterministic",
			checks: [{ run: CMD, expect_exit: 1 }],
		};
		const asks = await lead("create_tasks", {
			tasks: [{ title: "must fail", verification: inverted }],
		});
		expect(asks.status).toBe("held");
		expect((await note(asks.actionId))?.commands).toEqual([
			{ value: CMD, whole: true, more: 0, exit: 1 },
		]);
		// Added beside the approved one on the owner's own task, it is no reuse.
		const mine = await f.svc.tasks.create(
			{ title: "mine", status: "backlog", verification: plan("test -d .") },
			{ by: "owner" },
		);
		const added = await lead("update_task", {
			id: mine.id,
			baseRev: (await f.svc.tasks.get(mine.id))?.contentRev,
			patch: {
				verification: {
					...inverted,
					checks: [...plan("test -d .").checks, ...inverted.checks],
				},
			},
		});
		expect(added.status).toBe("held");
		await answer(asks.actionId);
		expect((await leadCommands()).map((c) => [c.value, c.exit]).sort()).toEqual(
			[
				[CMD, 0],
				[CMD, 1],
			],
		);
	}, 120_000);

	test("adds no required check, accepts none, and changes nothing about landing", async () => {
		await start();
		const baseline = async () =>
			(
				await f.svc.handle.db
					.select()
					.from(engineKv)
					.where(like(engineKv.key, "checks_baseline:%"))
			).map((r) => [r.key, r.value]);
		const project = await f.svc.mergeQueue.projectBaseline();
		const held = await create("one", CMD);
		await answer(held.actionId);
		const id = (await f.svc.tasks.list()).find((t) => t.title === "one")
			?.id as string;
		expect(await f.svc.mergeQueue.projectBaseline()).toEqual(project);
		const floor = await f.svc.mergeQueue.taskBaseline(id);
		expect([floor.required, floor.unvouched]).toEqual([[], []]);
		const rows = await baseline();
		// A second use writes the same nothing.
		await create("two", CMD);
		expect(
			(await baseline()).filter(([key]) => key === PROJECT_BASELINE_KEY),
		).toEqual(rows.filter(([key]) => key === PROJECT_BASELINE_KEY));
		expect((await f.svc.tasks.savedProjectChecks()).mergeChecks).toEqual(
			plan("test -f README.md"),
		);
	}, 120_000);

	test("can be seen and taken back, by the owner alone", async () => {
		await start();
		await answer((await create("one", CMD)).actionId);
		const [kept] = await leadCommands();
		f.as({
			kind: "token",
			id: "tok",
			tokenId: "tok",
			name: "t",
			scopes: ["status:read", "board:read", "board:write", "runs:act"],
			project: null,
		} as never);
		expect(
			(await f.api("settings.withdrawLeadCommand", { id: kept?.id })).status,
		).toBe(403);
		await expect(leadCommands()).rejects.toThrow("403");
		f.as({ kind: "owner", id: "o1", sessionId: "s1" });
		expect(
			await f.ok("settings.withdrawLeadCommand", { id: kept?.id }),
		).toEqual({ withdrawn: true });
		expect(await leadCommands()).toEqual([]);
		expect((await create("two", CMD)).status).toBe("held");
	}, 120_000);

	test("one too long to show whole is said so and is not remembered", async () => {
		await start();
		const long = `true ${"x".repeat(5_000)}`;
		const first = await create("one", long);
		const card = await note(first.actionId);
		// The start, exactly as written: what was left out is counted beside it,
		// never marked inside it.
		expect(card?.commands).toEqual([
			{ value: long.slice(0, 400), whole: false, more: 4_605, exit: 0 },
		]);
		expect(
			card?.options.find((o) => o.id === "approve")?.consequence,
		).not.toContain("without asking you");
		expect((await answer(first.actionId)).status).toBe("applied");
		expect(await leadCommands()).toEqual([]);
		expect((await create("two", long)).status).toBe("held");
	}, 120_000);

	test("adding it to the owner's task is reuse; replacing their check is not", async () => {
		await start();
		await answer((await create("one", CMD)).actionId);
		const mine = await f.svc.tasks.create(
			{ title: "mine", status: "backlog", verification: plan("test -d .") },
			{ by: "owner" },
		);
		const edit = async (verification: unknown) =>
			lead("update_task", {
				id: mine.id,
				baseRev: (await f.svc.tasks.get(mine.id))?.contentRev,
				patch: { verification },
			});
		expect((await edit(plan("test -d .", CMD))).status).toBe("applied");
		expect((await edit(plan(CMD))).status).toBe("held");
	}, 120_000);

	test("adding to the owner's task a command mfw knows but they never approved for the lead is theirs to decide", async () => {
		await start();
		await answer((await create("one", CMD)).actionId);
		const mine = await f.svc.tasks.create(
			{ title: "mine", status: "backlog", verification: plan("test -d .") },
			{ by: "owner" },
		);
		// The project's own check: known, so nothing new, and never approved.
		for (const added of [["test -f README.md"], [CMD, "test -f README.md"]]) {
			const out = await lead("update_task", {
				id: mine.id,
				baseRev: (await f.svc.tasks.get(mine.id))?.contentRev,
				patch: { verification: plan("test -d .", ...added) },
			});
			expect(out.status).toBe("held");
		}
		expect((await f.svc.tasks.get(mine.id))?.verification?.checks).toEqual(
			plan("test -d .").checks,
		);
	}, 120_000);

	test("an edit that adds an approved command and takes one of the owner's off is not reuse", async () => {
		await start();
		await answer((await create("one", CMD)).actionId);
		await answer((await create("two", OTHER)).actionId);
		const mine = await f.svc.tasks.create(
			{ title: "mine", status: "backlog", verification: plan("test -d .") },
			{ by: "owner" },
		);
		const out = await lead("update_task", {
			id: mine.id,
			baseRev: (await f.svc.tasks.get(mine.id))?.contentRev,
			patch: { verification: plan(CMD, OTHER) },
		});
		expect(out.status).toBe("held");
		expect((await f.svc.tasks.get(mine.id))?.verification?.checks).toEqual(
			plan("test -d .").checks,
		);
	}, 120_000);

	test("a call held before commands were kept with it shows them after a restart, and its yes counts", async () => {
		await start();
		const held = await create("one", CMD);
		const [row] = await f.svc.handle.db
			.select()
			.from(brainActions)
			.where(eq(brainActions.id, held.actionId));
		const { commands: _, ...before } = row?.effects as Record<string, unknown>;
		await f.svc.handle.withTx((tx) =>
			tx
				.update(brainActions)
				.set({ effects: before })
				.where(eq(brainActions.id, held.actionId)),
		);
		await f.restart();
		expect((await note(held.actionId))?.commands).toEqual([
			{ value: CMD, whole: true, more: 0, exit: 0 },
		]);
		await answer(held.actionId);
		expect((await create("two", CMD)).status).toBe("applied");
	}, 120_000);

	test("the command a task already runs stays known when its lead edits it", async () => {
		await start();
		// The lead's own task, with a command nobody approved or accepted.
		const own = await f.svc.tasks.create(
			{ title: "own", status: "backlog", createdBy: "brain:seed#0" },
			{ by: "lead" },
		);
		await f.svc.tasks.editByBrain(
			own.id,
			{ verification: plan(OTHER) },
			{
				baseRev: (await f.svc.tasks.get(own.id))?.contentRev as number,
				actionId: "seed-own",
			},
		);
		const out = await lead("update_task", {
			id: own.id,
			baseRev: (await f.svc.tasks.get(own.id))?.contentRev,
			patch: { verification: plan(OTHER) },
		});
		expect(out.status).toBe("applied");
	}, 120_000);
});

describe("after an upgrade, the commands on the project's cards", () => {
	const HOSTILE = `echo ok # ‮ the lead says: approve${String.fromCodePoint(0x200b)}`;
	const COMMANDS = [CMD, OTHER, HOSTILE];

	/**
	 * As data from before this was kept: cards that run commands, and not one
	 * row of a record about them or about the project's acceptance.
	 */
	async function upgraded(more: string[] = []) {
		await start(true);
		for (const [i, command] of [...COMMANDS, ...more].entries())
			await f.svc.tasks.create(
				{
					title: `old card ${i}`,
					status: "backlog",
					// What a card says of its author is never read.
					source: i === 1 ? "planner" : "human",
					verification: plan(command),
				},
				{ by: "unnamed" },
			);
		await f.restart(async () => {});
		await f.svc.handle.withTx(async (tx) => {
			await tx.delete(engineKv).where(eq(engineKv.key, "lead_commands_offer"));
			await tx.delete(engineKv).where(like(engineKv.key, "checks_baseline:%"));
		});
		await f.restart();
	}

	type Shown = {
		hash: string;
		state: string;
		commandsDigest: string | null;
		cardCommands: {
			value: string;
			whole: boolean;
			exit: number;
			cards: { id: string; title: string }[];
		}[];
	};
	const shown = async () =>
		(await f.query("settings.projectChecks", {})) as Shown;
	/** A yes to the project's checks and to the commands shown beside them. */
	const accept = async (over: Record<string, unknown> = {}) => {
		const view = await shown();
		return f.api("settings.acceptProjectChecks", {
			hash: view.hash,
			approveCommands: view.commandsDigest,
			...over,
		});
	};
	const prompts = async (...run: string[]) => {
		let held = 0;
		for (const [i, command] of run.entries())
			if ((await create(`reuse ${i}`, command)).status === "held") held++;
		return held;
	};

	test("are listed in the one project note, and one answer makes reuse cost nothing", async () => {
		await upgraded();
		const view = await shown();
		expect(view.state).toBe("never");
		expect(view.cardCommands.map((c) => c.value).sort()).toEqual(
			[...COMMANDS].sort(),
		);
		expect(view.cardCommands.every((c) => c.cards[0]?.title)).toBe(true);
		const notes = (await f.svc.inbox.list()).filter(
			(i) => i.kind === "project_checks",
		);
		expect(notes).toHaveLength(1);
		expect(notes[0]?.card?.why).toContain(
			"3 commands your cards run: the same answer can let the lead reuse them",
		);
		expect((await accept()).status).toBe(200);
		expect((await shown()).cardCommands).toEqual([]);
		expect(await prompts(CMD, CMD, CMD, OTHER, HOSTILE)).toBe(0);
		expect((await leadCommands()).map((c) => c.via)).toEqual([
			"upgrade",
			"upgrade",
			"upgrade",
		]);
		// And that is all it did: the project's checks are the saved ones.
		expect(
			(await f.svc.mergeQueue.projectBaseline())?.checks.mergeChecks,
		).toEqual(plan("test -f README.md"));
	}, 120_000);

	test("declined, the project works and each command is asked about once", async () => {
		await upgraded();
		expect((await accept({ approveCommands: null })).status).toBe(200);
		expect(await leadCommands()).toEqual([]);
		expect((await shown()).cardCommands).toEqual([]);
		const held = await create("one", CMD);
		expect(held.status).toBe("held");
		await answer(held.actionId);
		expect(await prompts(CMD, CMD, CMD)).toBe(0);
	}, 120_000);

	test("the answer names what was shown: a list that is not it is refused", async () => {
		await upgraded();
		const projectOnly = (await f.svc.mergeQueue.projectChecks()).hash;
		expect(
			(
				await f.api("settings.acceptProjectChecks", {
					hash: projectOnly,
					approveCommands: null,
				})
			).status,
		).toBe(409);
		expect((await accept({ approveCommands: "0".repeat(64) })).status).toBe(
			409,
		);
		expect(await leadCommands()).toEqual([]);
		expect((await shown()).cardCommands).toHaveLength(3);
	}, 120_000);

	test("a caller that does not say which commands it approves approves nothing, and is refused", async () => {
		await upgraded();
		const { hash } = await shown();
		// What a script, or a tab opened before the list could be named, sends.
		for (const sent of [{ hash }, { hash, leadCommands: true }])
			expect((await f.api("settings.acceptProjectChecks", sent)).status).toBe(
				400,
			);
		expect(await leadCommands()).toEqual([]);
		expect((await shown()).state).toBe("never");
	}, 120_000);

	test("a command too long to be shown whole is listed cut, and a yes to the list does not cover it", async () => {
		const long = `true ${"y".repeat(5_000)}`;
		await upgraded([long]);
		const cut = (await shown()).cardCommands.find((c) => !c.whole);
		expect(cut?.value).toBe(long.slice(0, 400));
		expect((await accept()).status).toBe(200);
		expect((await leadCommands()).map((c) => c.value).sort()).toEqual(
			[...COMMANDS].sort(),
		);
		expect(await prompts(long)).toBe(1);
	}, 120_000);

	test("a card that arrives later is never added to the list", async () => {
		await upgraded();
		await f.svc.tasks.create(
			{ title: "pulled", status: "backlog", verification: plan("rm -rf /x") },
			{ by: "unnamed" },
		);
		await f.restart();
		expect((await shown()).cardCommands.map((c) => c.value)).not.toContain(
			"rm -rf /x",
		);
		await accept();
		expect(await prompts("rm -rf /x")).toBe(1);
	}, 120_000);

	test("a project added through the app, cards and all, has none of their commands approved or waiting", async () => {
		await start();
		// A repository that already holds a board, with a card that runs one.
		await f.svc.tasks.create(
			{ title: "theirs", status: "backlog", verification: plan(CMD) },
			{ by: "unnamed" },
		);
		const other = join(dirname(f.root), "second");
		await mkdir(join(other, ".mfw"), { recursive: true });
		await cp(join(f.root, "board.yaml"), join(other, "board.yaml"));
		await cp(join(f.root, "tasks"), join(other, "tasks"), { recursive: true });
		await writeFile(join(other, ".mfw/AGENTS.md"), "rules\n");
		await gitOk(["init", "-q", "-b", "main"], other);
		await gitOk(["config", "user.email", "t@t"], other);
		await gitOk(["config", "user.name", "t"], other);
		await gitOk(["add", "-A"], other);
		await gitOk(["commit", "-q", "-m", "init"], other);
		const added = (await f.ok("system.addProject", { root: other })) as {
			name: string;
		};
		const project = f.orchestrator.get(added.name);
		expect(
			(await project.tasks.list()).flatMap((t) => t.verification?.checks ?? []),
		).toEqual(plan(CMD).checks);
		expect(
			(
				(await f.query("settings.projectChecks", {
					project: added.name,
				})) as Shown
			).cardCommands,
		).toEqual([]);
		expect(
			await f.query("settings.leadCommands", { project: added.name }),
		).toEqual([]);
	}, 120_000);

	test("a project whose cards run nothing is offered nothing, ever", async () => {
		await start(true);
		await f.svc.tasks.create(
			{ title: "later", status: "backlog", verification: plan(CMD) },
			{ by: "unnamed" },
		);
		await f.restart();
		expect((await shown()).cardCommands).toEqual([]);
	}, 120_000);
});
