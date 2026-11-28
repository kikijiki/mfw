import "../../../../packages/daemon/test/support/tmux-test-socket.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AppRouter, appRouter } from "@mfw/api";
import { TOKEN_PROCEDURES } from "@mfw/api/token-access";
import { AuthService, type IssuedSession } from "@mfw/daemon/auth/service";
import type { TokenScope } from "@mfw/daemon/auth/tokens";
import { taskProvenance } from "@mfw/daemon/brain-runtime/provenance";
import { createTRPCClient, httpLink } from "@trpc/client";
import superjson from "superjson";
import {
	type BrainFixture,
	brainFixture,
} from "../../../../packages/daemon/test/support/brain-fixture.ts";
import { STUB_BRAIN } from "../../../../packages/daemon/test/support/brain-spawn.ts";
import { decisions, events } from "../../../../packages/db/src/schema.ts";
import { recordRunUsage } from "../../../../packages/db/src/spend.ts";
import { makeClient } from "../../../../packages/mcp/src/client.ts";
import { mcpTools } from "../../../../packages/mcp/src/tools.ts";
import { guardRequest, REQUEST_KEY_HEADER } from "./auth-guard";
import { serveTrpc } from "./trpc-handler";

/**
 * An API token is not the owner. Over real HTTP: a minted token, the app's own
 * request guard and tRPC handler, the MCP server's client, a booted daemon
 * with the scripted fake agent. The owner acts through a signed-in session.
 */

const PROJECT = "brainy";
const ENDPOINT = "/api/trpc";
const LIVE = ["starting", "running", "ended", "finalizing"];

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const done of cleanups.splice(0).reverse()) await done();
});

async function app(scopes: TokenScope[] = ["runs:act", "board:read"]) {
	const fx: BrainFixture = await brainFixture({
		brain: STUB_BRAIN,
		project: {
			budgets: { agents: { "claude-cli": { window: "day", limitUsd: 50 } } },
		},
	});
	cleanups.push(() => fx.cleanup());
	const dir = mkdtempSync(join(tmpdir(), "mfw-token-actor-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	const auth = await AuthService.open(join(dir, "auth.db"), {
		passwordCheckIntervalMs: 0,
	});
	cleanups.push(() => auth.close());
	const session: IssuedSession = await auth.setup(
		(await auth.beginFirstRun()) as string,
		"correct horse battery",
	);
	const minted = await auth.createToken({
		name: "ci",
		scopes: [...scopes, "board:write", "status:read"],
	});
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		idleTimeout: 60,
		fetch: async (req) =>
			serveTrpc(
				req,
				await guardRequest(req, {
					auth,
					base: "/",
					env: {},
					api: true,
					bearer: true,
				}),
				{ auth, endpoint: ENDPOINT, orchestrator: async () => fx.orchestrator },
			),
	});
	cleanups.push(() => server.stop(true));
	const url = `http://127.0.0.1:${server.port}${ENDPOINT}`;
	const token = makeClient(url, minted.token);
	const owner = createTRPCClient<AppRouter>({
		links: [
			httpLink({
				url,
				transformer: superjson,
				headers: () => ({
					cookie: `mfw_session=${session.token}`,
					[REQUEST_KEY_HEADER]: session.requestKey,
				}),
			}),
		],
	});
	const task = await fx.svc.tasks.create({
		title: "plain work",
		body: "x",
		status: "ready",
	});
	const rows = async () =>
		(await fx.svc.registry.list({ taskId: task.id })).length;
	const start = () =>
		token.runs.startTask.mutate({ project: PROJECT, taskId: task.id });
	/** Every audit row and status event that names a person as the actor. */
	const asTheOwner = async () => ({
		decisions: (await fx.svc.handle.db.select().from(decisions)).filter(
			(d) => d.role === "human",
		),
		moves: (await fx.svc.handle.db.select().from(events)).filter(
			(e) =>
				e.type === "task.status_changed" &&
				(e.payload as { actor?: string }).actor === "human",
		),
	});
	const settled = (runId: string) =>
		fx.until(
			async () => {
				const run = await fx.svc.registry.get(runId);
				const t = await fx.svc.tasks.get(task.id);
				return !LIVE.includes(run?.state ?? "") && !t?.claimedByGroupId;
			},
			{ timeoutMs: 60_000, what: "the stopped run to settle" },
		);
	return {
		fx,
		token,
		minted,
		owner,
		task,
		rows,
		start,
		asTheOwner,
		settled,
	};
}

/** The start is refused, and left no run and no claim behind. */
async function refused(d: Awaited<ReturnType<typeof app>>) {
	const before = await d.rows();
	const outcome = await d.start().then(
		() => "STARTED",
		// A refusal the caller can act on, never a server failure.
		(error: { data?: { httpStatus?: number } }) => error.data?.httpStatus,
	);
	expect(outcome).toBe(412);
	expect(await d.rows()).toBe(before);
	expect((await d.fx.svc.tasks.get(d.task.id))?.status).toBe("ready");
}

describe("a token's start does not get past the owner's pause", () => {
	test("the owner's pause of the task", async () => {
		const d = await app();
		await d.fx.plan("hang");
		await d.owner.holds.pause.mutate({
			project: PROJECT,
			taskIds: [d.task.id],
		});
		await refused(d);
		// The owner's own Run still can.
		const { runId } = await d.owner.runs.startTask.mutate({
			project: PROJECT,
			taskId: d.task.id,
		});
		expect((await d.fx.svc.registry.get(runId))?.state).toBe("running");
	}, 90_000);

	test("the owner's Pause of a run", async () => {
		const d = await app();
		await d.fx.plan("hang", "hang");
		const { runId } = await d.owner.runs.startTask.mutate({
			project: PROJECT,
			taskId: d.task.id,
		});
		await d.owner.runs.pause.mutate({ project: PROJECT, runId });
		await d.settled(runId);
		await refused(d);
	}, 90_000);

	test("a task whose run waits at its own spending cap", async () => {
		const d = await app();
		await recordRunUsage(d.fx.svc.handle.db, {
			runId: "used-share",
			accountKey: "claude-cli",
			taskId: d.task.id,
			usage: { costUsd: 30 },
			ts: new Date(),
		});
		await d.fx.svc.budgets.evaluate();
		await refused(d);
	}, 90_000);

	test("an account limit reached: no token confirms past it", async () => {
		const d = await app();
		for (const [runId, costUsd] of [
			["a", 20],
			["b", 20],
			["c", 10],
		] as const)
			await recordRunUsage(d.fx.svc.handle.db, {
				runId,
				accountKey: "claude-cli",
				usage: { costUsd },
				ts: new Date(),
			});
		await d.fx.svc.budgets.evaluate();
		await refused(d);
		await expect(
			d.token.runs.startTask.mutate({
				project: PROJECT,
				taskId: d.task.id,
				overBudget: true,
			}),
		).rejects.toThrow(/not available to this token|overBudget/);
		expect(await d.rows()).toBe(0);
	}, 90_000);

	test("the owner's stop of the project's dispatch", async () => {
		const d = await app();
		await d.fx.svc.scheduler.setEnabled(false, "stopped by the owner");
		await refused(d);
	}, 90_000);
});

describe("what a token does is recorded as the token's", () => {
	test("every mutation a token may call", async () => {
		const d = await app();
		const mcp = mcpTools(d.token);
		await d.fx.plan("hang", "hang");

		const made = await mcp.create_task({ project: PROJECT, title: "from ci" });
		await mcp.edit_task({
			project: PROJECT,
			id: made.id,
			patch: { title: "from ci, renamed" },
		});
		await mcp.criteria({
			project: PROJECT,
			id: made.id,
			op: "add",
			text: "it works",
		});
		await mcp.move_task({ project: PROJECT, id: made.id, to: "ready" });
		await mcp.move_task({ project: PROJECT, id: made.id, to: "backlog" });
		const { runId } = await d.start();
		await d.token.runs.stop.mutate({ project: PROJECT, runId });
		await d.settled(runId);

		const owner = await d.asTheOwner();
		expect(owner.decisions).toEqual([]);
		expect(owner.moves).toEqual([]);

		const rows = await d.fx.svc.handle.db.select().from(decisions);
		const mine = rows.filter((r) => (r.role as string) === "token");
		expect(mine.map((r) => r.action).sort()).toEqual([
			"runs.start",
			"runs.stop",
			"tasks.create",
			"tasks.move",
			"tasks.move",
			"tasks.update",
		]);
		for (const row of mine)
			expect(row.input.principal).toMatchObject({
				kind: "token",
				id: `token:${d.minted.info.id}`,
				name: "ci",
			});

		const task = await d.fx.svc.tasks.get(made.id);
		expect(task?.source).toBe("token");
		expect(task && taskProvenance(task)).toBe("agent");

		const actors = (await d.fx.svc.handle.db.select().from(events))
			.filter(
				(e) =>
					e.type === "task.status_changed" &&
					[made.id, d.task.id].includes(e.taskId ?? ""),
			)
			.map((e) => (e.payload as { actor: string }).actor);
		expect(actors).toContain("token");
	}, 120_000);

	test("the list above is every mutation a token may call", () => {
		const procedures = (
			appRouter as unknown as {
				_def: { procedures: Record<string, { _def: { type: string } }> };
			}
		)._def.procedures;
		expect(
			[...TOKEN_PROCEDURES.keys()]
				.filter((path) => procedures[path]?._def.type === "mutation")
				.sort(),
		).toEqual([
			// changes which topics a token's own stream carries: no actor
			"live.subscribe",
			"runs.startTask",
			"runs.stop",
			"tasks.create",
			"tasks.criteria",
			"tasks.move",
			"tasks.update",
		]);
	});
});
