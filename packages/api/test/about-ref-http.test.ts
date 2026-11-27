import { describe, expect, test } from "bun:test";
import type { Orchestrator, ProjectServices } from "@mfw/daemon/services";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import superjson from "superjson";
import { BAD_ABOUT_REFS } from "../../core/test/support/bad-refs.ts";
import { appRouter } from "../src/root.ts";

/**
 * An `about` ref outside the grammar is refused over HTTP with a 400, before
 * anything reads it: `brain.chatAsk` (what the owner points at in a question)
 * and `brain.message` (what a note to the lead concerns).
 */

const calls: unknown[] = [];
const svc = {
	name: "alpha",
	brainRuntime: {
		chat: {
			ask: async (i: unknown) => {
				calls.push(i);
				return { id: "Q1", duplicate: false };
			},
		},
		human: {
			message: async (i: unknown) => {
				calls.push(i);
				return { decisionId: 1, about: null };
			},
		},
	},
} as unknown as ProjectServices;
const orchestrator = {
	get: () => svc,
	list: () => [svc],
} as unknown as Orchestrator;

async function post(path: string, input: Record<string, unknown>) {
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
	return res.status;
}

const ask = (about: string) =>
	post("brain.chatAsk", {
		project: "alpha",
		text: "why",
		key: "submit-key-1",
		about,
	});
const message = (about: string) =>
	post("brain.message", { project: "alpha", text: "hold it", about });

describe("an about ref outside the grammar is a 400 over HTTP", () => {
	for (const [name, bad] of BAD_ABOUT_REFS)
		test(name, async () => {
			calls.length = 0;
			expect(await ask(bad)).toBe(400);
			expect(await message(bad)).toBe(400);
			expect(calls).toEqual([]);
		});

	test("a real ref is taken", async () => {
		calls.length = 0;
		expect(await ask("task:MFW-3")).toBe(200);
		expect(await message("run:01JQ2ZZZZ")).toBe(200);
		expect(calls).toHaveLength(2);
	});

	test("a message is about a task, a run or a decision only", async () => {
		calls.length = 0;
		for (const about of ["brain", "group:01JGROUP", "turn:01J"])
			expect(await message(about)).toBe(400);
		expect(calls).toEqual([]);
	});
});
