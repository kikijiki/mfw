import "../../../../packages/daemon/test/support/tmux-test-socket.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AppRouter, appRouter } from "@mfw/api";
import { OWNER_ONLY_PROCEDURES, TOKEN_PROCEDURES } from "@mfw/api/token-access";
import { AuthService, type IssuedSession } from "@mfw/daemon/auth/service";
import { TOKEN_SCOPES } from "@mfw/daemon/auth/tokens";
import { createTRPCClient, httpLink } from "@trpc/client";
import superjson from "superjson";
import {
	type BrainFixture,
	brainFixture,
} from "../../../../packages/daemon/test/support/brain-fixture.ts";
import { STUB_BRAIN } from "../../../../packages/daemon/test/support/brain-spawn.ts";
import { decisions } from "../../../../packages/db/src/schema.ts";
import { guardRequest, REQUEST_KEY_HEADER } from "./auth-guard";
import { serveTrpc } from "./trpc-handler";

/**
 * Only the owner lowers or accepts a floor. Over real HTTP, with a token that
 * holds EVERY scope there is: the app's own request guard and tRPC handler, and
 * a booted daemon. The owner acts through a signed-in session.
 */

const PROJECT = "brainy";
const ENDPOINT = "/api/trpc";
const PROCEDURES = [
	"settings.projectChecks",
	"settings.acceptProjectChecks",
	"tasks.heldChecks",
	"tasks.retireCheck",
];

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const done of cleanups.splice(0).reverse()) await done();
});

async function app() {
	const fx: BrainFixture = await brainFixture({ brain: STUB_BRAIN });
	cleanups.push(() => fx.cleanup());
	const dir = mkdtempSync(join(tmpdir(), "mfw-token-checks-"));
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
		scopes: [...TOKEN_SCOPES],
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
	const client = (headers: Record<string, string>) =>
		createTRPCClient<AppRouter>({
			links: [
				httpLink({ url, transformer: superjson, headers: () => headers }),
			],
		});
	const token = client({ authorization: `Bearer ${minted.token}` });
	const owner = client({
		cookie: `mfw_session=${session.token}`,
		[REQUEST_KEY_HEADER]: session.requestKey,
	});
	const nobody = client({});
	const task = await fx.svc.tasks.create(
		{
			title: "an epic",
			type: "epic",
			verification: {
				verifier: "deterministic",
				checks: [{ run: "test -f kept", expect_exit: 0 }],
			},
		},
		{ by: "owner" },
	);
	return { fx, url, token, owner, nobody, task };
}

const status = (call: Promise<unknown>) =>
	call.then(
		() => 200,
		(error: {
			data?: { httpStatus?: number };
			meta?: { response?: { status?: number } };
		}) => error.data?.httpStatus ?? error.meta?.response?.status,
	);

type App = Awaited<ReturnType<typeof app>>;

/** Each of the four, as one client calls it, with arguments that would work. */
async function calls(d: App, who: App["owner"]) {
	const shown = await d.owner.settings.projectChecks.query({
		project: PROJECT,
	});
	const held = await d.owner.tasks.heldChecks.query({
		project: PROJECT,
		id: d.task.id,
	});
	const key = held?.[0]?.key as string;
	return {
		"settings.projectChecks": () =>
			who.settings.projectChecks.query({ project: PROJECT }),
		"settings.acceptProjectChecks": () =>
			who.settings.acceptProjectChecks.mutate({
				project: PROJECT,
				hash: shown.hash,
			}),
		"tasks.heldChecks": () =>
			who.tasks.heldChecks.query({ project: PROJECT, id: d.task.id }),
		"tasks.retireCheck": () =>
			who.tasks.retireCheck.mutate({ project: PROJECT, id: d.task.id, key }),
	};
}

const standing = async (d: App) => ({
	accepted: (await d.fx.svc.mergeQueue.projectBaseline())?.digest ?? null,
	floor: (await d.fx.svc.mergeQueue.taskBaseline(d.task.id)).required,
	card: (await d.fx.svc.tasks.get(d.task.id))?.verification,
});

const audit = async (d: App) =>
	(await d.fx.svc.handle.db.select().from(decisions))
		.filter((r) =>
			["settings.acceptProjectChecks", "tasks.retireCheck"].includes(
				r.action ?? "",
			),
		)
		.map((r) => [r.action, r.role]);

describe("the checks' owner-only procedures", () => {
	test("each is declared owner-only and no token scope lists it", () => {
		const procedures = (
			appRouter as unknown as { _def: { procedures: object } }
		)._def.procedures;
		for (const path of PROCEDURES) {
			expect(Object.keys(procedures)).toContain(path);
			expect([path, OWNER_ONLY_PROCEDURES.has(path)]).toEqual([path, true]);
			expect([path, TOKEN_PROCEDURES.has(path)]).toEqual([path, false]);
		}
	});

	test("a token with every scope, and nobody, are refused and change nothing", async () => {
		const d = await app();
		const before = await standing(d);
		// The token works: it is the procedure that refuses it.
		expect(
			await status(
				d.token.tasks.get.query({ project: PROJECT, id: d.task.id }),
			),
		).toBe(200);
		for (const [who, expected] of [
			[d.token, 403],
			[d.nobody, 401],
		] as const)
			for (const [path, call] of Object.entries(await calls(d, who)))
				expect([path, await status(call())]).toEqual([path, expected]);
		expect(await standing(d)).toEqual(before);
		expect(await audit(d)).toEqual([]);
	}, 90_000);

	test("the signed-in owner may, and the record says it was the owner", async () => {
		const d = await app();
		for (const [path, call] of Object.entries(await calls(d, d.owner)))
			expect([path, await status(call())]).toEqual([path, 200]);
		const after = await standing(d);
		expect([after.floor, after.card]).toEqual([[], null]);
		expect(after.accepted).not.toBeNull();
		expect((await audit(d)).sort()).toEqual([
			["settings.acceptProjectChecks", "human"],
			["tasks.retireCheck", "human"],
		]);
	}, 90_000);

	test("the daemon refuses a look-alike owner and a token's actor", async () => {
		const d = await app();
		const before = await standing(d);
		for (const actor of [
			{ kind: "owner" },
			{ kind: "token", id: "token:x", name: "x" },
			{ kind: "lead" },
		]) {
			await expect(
				d.fx.svc.tasks.retireCheck(actor as never, d.task.id, "0".repeat(32)),
			).rejects.toThrow("only the owner");
			await expect(
				d.fx.svc.mergeQueue.acceptProjectChecks(actor as never, "h"),
			).rejects.toThrow("only the owner");
		}
		expect(await standing(d)).toEqual(before);
	}, 90_000);
});
