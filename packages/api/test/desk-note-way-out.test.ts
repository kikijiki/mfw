import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { applyEnvCard } from "@mfw/daemon/containment/dev-env-card";
import { InboxService } from "@mfw/daemon/inbox";
import { HOST_MERGE_TOOL } from "@mfw/daemon/merge-gate";
import type { Orchestrator, ProjectServices } from "@mfw/daemon/services";
import { brainActions, inboxDismissals, mergeJobs, runs } from "@mfw/db/schema";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import superjson from "superjson";
import {
	type BrainUnit,
	brainUnit,
} from "../../daemon/test/support/brain-unit.ts";
import { appRouter } from "../src/root.ts";

/**
 * Every note whose approval can be refused leaves a way out, over HTTP: a
 * refusal is never a 500; declining clears the card whatever the host can or
 * cannot record; and "Not now" takes any of them off the desk with nothing
 * approved and nothing declined, still listed among the notes.
 */

let unit: BrainUnit | undefined;
afterEach(async () => {
	await unit?.cleanup();
	unit = undefined;
});

async function server(options: Parameters<typeof brainUnit>[0] = {}) {
	const u = await brainUnit(options);
	unit = u;
	const inbox = new InboxService({
		handle: u.handle,
		project: "unit",
		tasks: u.tasks,
	});
	const svc = {
		name: "unit",
		handle: u.handle,
		brainRuntime: u.runtime,
		inbox,
	} as unknown as ProjectServices;
	const orchestrator = {
		get: () => svc,
		list: () => [svc],
	} as unknown as Orchestrator;
	const post = async (path: string, input: Record<string, unknown>) => {
		const res = await fetchRequestHandler({
			endpoint: "/api/trpc",
			router: appRouter,
			req: new Request(`http://localhost/api/trpc/${path}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(superjson.serialize(input)),
			}),
			createContext: () => ({
				orchestrator,
				principal: { kind: "internal", id: "internal" } as const,
			}),
		});
		const body = (await res.json()) as {
			result?: { data: { json: Record<string, unknown> } };
		};
		return { status: res.status, data: body.result?.data.json };
	};
	const resolve = (actionId: string, approve: boolean) =>
		post("brain.resolveDecision", { project: "unit", actionId, approve });
	const dismiss = (itemId: string) =>
		post("inbox.dismiss", { project: "unit", itemId });
	return { u, inbox, resolve, dismiss };
}

const card = (
	u: BrainUnit,
	id: string,
	tool: string,
	args: Record<string, unknown>,
) =>
	u.handle.db.insert(brainActions).values({
		id,
		idemKey: `${tool}:${id}`,
		sessionId: "s",
		turnRunId: "t",
		tool,
		args,
		status: "held",
		effects: {
			rights: { actionClass: "host_executed_merge", cause: "default" },
		},
		createdAt: new Date(),
	});

const env = (over: Record<string, unknown> = {}) => ({
	project: "unit",
	commit: "d".repeat(40),
	source: "mise",
	files: [],
	configHash: "h",
	...over,
});

const realEnv: NonNullable<Parameters<typeof brainUnit>[0]> = {
	envDecision: (args, approved) =>
		applyEnvCard(
			{
				mfwHome: join(import.meta.dir, "no-such-home"),
				root: join(import.meta.dir, "no-such-project"),
				config: undefined,
			},
			args,
			approved,
		),
};

const HELD: [string, string, Record<string, unknown>][] = [
	[
		"an environment note with a short commit",
		"env_allow",
		env({ commit: "abc" }),
	],
	[
		"an environment note with no commit or files",
		"env_allow",
		{ project: "unit" },
	],
	["an environment note whose folder is gone", "env_allow", env()],
	["a note for a tool the host does not know", "launch_rockets", {}],
	[
		"a host merge note that lost its job",
		HOST_MERGE_TOOL,
		{ runId: "r", branch: "b", target: "main", paths: [".envrc"] },
	],
	["a merge call that no longer makes sense", "merge", { taskId: 5 }],
	["a spawn call that no longer makes sense", "spawn", {}],
];

describe("a held note whose approval is refused", () => {
	for (const [name, tool, args] of HELD)
		test(`${name}: no 500, and declining clears it`, async () => {
			const s = await server(realEnv);
			await card(s.u, "n1", tool, args);
			const yes = await s.resolve("n1", true);
			expect(yes.status).toBeLessThan(500);
			const listed = (await s.inbox.list()).find((i) => i.requestId === "n1");
			if (listed) {
				// Refused and still there: both ways out are on the note.
				const ids = listed.card?.options.map((o) => o.id);
				expect(ids).toContain("decline");
				expect(ids).toContain("later");
			}
			const no = await s.resolve("n1", false);
			expect(no.status).toBe(200);
			expect(
				(await s.inbox.list()).filter((i) => i.requestId === "n1"),
			).toEqual([]);
		});

	for (const [name, tool, args] of HELD)
		test(`${name}: Not now sets it aside with nothing approved or declined`, async () => {
			const s = await server(realEnv);
			await card(s.u, "n1", tool, args);
			const before = (await s.inbox.list()).find((i) => i.requestId === "n1");
			expect(before?.attention).toBe("act");
			expect((await s.dismiss(before?.id ?? "")).status).toBe(200);
			const after = (await s.inbox.list()).find((i) => i.requestId === "n1");
			expect(after?.deferred).toBe(true);
			expect(after?.attention).toBe("know");
			const held = await s.u.runtime.actions.heldActions();
			expect(held.map((h) => [h.id, h.status])).toEqual([["n1", "held"]]);
			// It can still be answered from the notes.
			expect((await s.resolve("n1", false)).status).toBe(200);
		});

	test("an environment note declined with nowhere to write it says so", async () => {
		const s = await server(realEnv);
		await card(s.u, "n1", "env_allow", env({ commit: "abc" }));
		const no = await s.resolve("n1", false);
		expect(no.data).toMatchObject({ status: "rejected", unrecorded: true });
	});
});

describe("Not now on the other notes that can refuse an answer", () => {
	const run = (id: string, over: Partial<typeof runs.$inferInsert> = {}) => ({
		id,
		kind: "task" as const,
		state: "running" as const,
		label: "an agent",
		model: "m",
		cwd: "/nowhere",
		startedAt: new Date(1_000),
		...over,
	});
	const parked = async (s: Awaited<ReturnType<typeof server>>) => {
		const t = await s.u.tasks.create({ title: "parked work", status: "ready" });
		await s.u.handle.db
			.insert(runs)
			.values(run("run-1", { state: "completed" }));
		await s.u.handle.db.insert(mergeJobs).values({
			runId: "run-1",
			taskId: t.id,
			branch: "mfw/x",
			targetBranch: "main",
			state: "parked",
			parkRetries: 99,
			error: "conflict",
			enqueuedAt: new Date(1_000),
			updatedAt: new Date(1_000),
		});
	};
	const waiting = async (
		s: Awaited<ReturnType<typeof server>>,
		requestId: string,
	) => {
		await s.u.handle.db
			.insert(runs)
			.values(
				run("run-2", {
					activity: "awaiting_approval",
					activityDetail: { pendingApprovals: [requestId] },
				}),
			)
			.onConflictDoUpdate({
				target: runs.id,
				set: { activityDetail: { pendingApprovals: [requestId] } },
			});
	};

	test("a parked merge is set aside and stays listed", async () => {
		const s = await server();
		await parked(s);
		const note = (await s.inbox.list()).find((i) => i.kind === "merge_parked");
		expect(note?.card?.options.map((o) => o.id)).toContain("later");
		expect((await s.dismiss(note?.id ?? "")).status).toBe(200);
		const after = (await s.inbox.list()).find((i) => i.kind === "merge_parked");
		expect([after?.deferred, after?.attention]).toEqual([true, "know"]);
		// A later prune keeps it set aside while it is the same note.
		await s.inbox.prune();
		expect(
			(await s.inbox.list()).find((i) => i.kind === "merge_parked")?.deferred,
		).toBe(true);
	});

	// What an owner sees after upgrading: no migration reads the old rows.
	test("a dismissal made before the upgrade hides it no more: it is back, waiting", async () => {
		const s = await server();
		await parked(s);
		const id =
			(await s.inbox.list()).find((i) => i.kind === "merge_parked")?.id ?? "";
		// The row the old daemon wrote: the note's own id.
		await s.u.handle.db
			.insert(inboxDismissals)
			.values({ itemId: id, dismissedAt: new Date() });
		const back = (await s.inbox.list()).find((i) => i.id === id);
		expect([back?.attention, back?.deferred]).toEqual(["act", undefined]);
		// A dismissed merge session calls the same dismissal: now it sets the note aside, listed.
		await s.inbox.dismiss(id);
		const after = (await s.inbox.list()).find((i) => i.id === id);
		expect([after?.attention, after?.deferred]).toEqual(["know", true]);
		// And a new park of the same job is a new note.
		await s.u.handle.db
			.update(mergeJobs)
			.set({ error: "another conflict", updatedAt: new Date(2_000) });
		expect(
			(await s.inbox.list()).find((i) => i.id === id)?.deferred,
		).toBeUndefined();
	});

	test("a tool approval is set aside, and the next request is a new note", async () => {
		const s = await server();
		await waiting(s, "req-1");
		const note = (await s.inbox.list()).find(
			(i) => i.kind === "approval_pending",
		);
		expect(note?.card?.options.map((o) => o.id)).toContain("later");
		await s.dismiss(note?.id ?? "");
		expect(
			(await s.inbox.list()).find((i) => i.kind === "approval_pending")
				?.deferred,
		).toBe(true);
		await waiting(s, "req-2");
		const next = (await s.inbox.list()).find(
			(i) => i.kind === "approval_pending",
		);
		expect([next?.deferred, next?.attention]).toEqual([undefined, "act"]);
		// And it can be set aside in its turn.
		await s.dismiss(next?.id ?? "");
		expect(
			(await s.inbox.list()).find((i) => i.kind === "approval_pending")
				?.deferred,
		).toBe(true);
	});
});
