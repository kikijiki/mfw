import { afterEach, describe, expect, test } from "bun:test";
import { InboxService } from "@mfw/daemon/inbox";
import { isWaiting } from "@mfw/daemon/lead/note-order";
import type { Orchestrator, ProjectServices } from "@mfw/daemon/services";
import { brainActions, inboxDismissals } from "@mfw/db/schema";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import superjson from "superjson";
import {
	type BrainUnit,
	brainUnit,
} from "../../daemon/test/support/brain-unit.ts";
import { appRouter } from "../src/root.ts";
import {
	OWNER_ONLY_PROCEDURES,
	TOKEN_PROCEDURES,
} from "../src/token-access.ts";

/**
 * A note the owner brings back from "set aside" waits for them again: in the
 * list, in its class and in every count. Nothing else changes: the held call
 * is as held as it was, and other set-aside notes stay set aside.
 */

let unit: BrainUnit | undefined;
afterEach(async () => {
	await unit?.cleanup();
	unit = undefined;
});

async function server() {
	const u = await brainUnit();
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
	const post = async (path: string, itemId: string) => {
		const res = await fetchRequestHandler({
			endpoint: "/api/trpc",
			router: appRouter,
			req: new Request(`http://localhost/api/trpc/${path}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(superjson.serialize({ project: "unit", itemId })),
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
	for (const id of ["n1", "n2"])
		await u.handle.db.insert(brainActions).values({
			id,
			idemKey: id,
			sessionId: "s",
			turnRunId: "t",
			tool: "spawn",
			args: { taskId: id },
			status: "held",
			effects: { rights: { actionClass: "dispatch", cause: "default" } },
			createdAt: new Date(),
		});
	const note = async (requestId: string) => {
		const found = (await inbox.list()).find((i) => i.requestId === requestId);
		if (!found) throw new Error(`no note ${requestId}`);
		return found;
	};
	const waiting = async () =>
		(await inbox.list())
			.filter((i) => isWaiting(i) && i.attention === "act")
			.map((i) => i.requestId)
			.sort();
	return { u, inbox, post, note, waiting };
}

describe("bringing a set-aside note back", () => {
	test("it waits again, as it did, and only it", async () => {
		const s = await server();
		const before = await s.note("n1");
		expect(await s.waiting()).toEqual(["n1", "n2"]);
		for (const id of ["n1", "n2"])
			await s.post("inbox.dismiss", (await s.note(id)).id);
		expect(await s.waiting()).toEqual([]);

		const back = await s.post("inbox.bringBack", before.id);
		expect([back.status, back.data]).toEqual([200, { restored: true }]);
		expect(await s.note("n1")).toEqual(before);
		expect(await s.waiting()).toEqual(["n1"]);
		expect((await s.note("n2")).deferred).toBe(true);
		expect(
			(await s.u.runtime.actions.heldActions()).map((h) => h.status),
		).toEqual(["held", "held"]);
		// It stays back after a prune, and can be set aside again.
		await s.inbox.prune();
		expect(await s.waiting()).toEqual(["n1"]);
		await s.post("inbox.dismiss", before.id);
		expect(await s.waiting()).toEqual([]);
	});

	test("a note that is gone, or was never set aside, restores nothing and says so", async () => {
		const s = await server();
		const id = (await s.note("n1")).id;
		for (const target of [id, "no-such-note"])
			expect((await s.post("inbox.bringBack", target)).data).toEqual({
				restored: false,
			});
		expect(await s.waiting()).toEqual(["n1", "n2"]);
	});

	test("it undoes no other dismissal", async () => {
		const s = await server();
		await s.u.handle.db
			.insert(inboxDismissals)
			.values({ itemId: "something:else", dismissedAt: new Date() });
		await s.post("inbox.bringBack", "something:else");
		expect(
			(await s.u.handle.db.select().from(inboxDismissals)).map((r) => r.itemId),
		).toEqual(["something:else"]);
	});

	test("only the owner may", () => {
		expect(OWNER_ONLY_PROCEDURES.has("inbox.bringBack")).toBe(true);
		expect(TOKEN_PROCEDURES.has("inbox.bringBack")).toBe(false);
	});
});
