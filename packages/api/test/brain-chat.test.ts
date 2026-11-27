import { describe, expect, test } from "bun:test";
import { ChatError } from "@mfw/daemon/brain-runtime/chat-thread";
import { DirectionError } from "@mfw/daemon/brain-runtime/directions";
import type { Orchestrator, ProjectServices } from "@mfw/daemon/services";
import { createCaller } from "../src/root.ts";

function setup() {
	const calls: unknown[][] = [];
	const svc = {
		name: "alpha",
		brainRuntime: {
			chat: {
				view: async () => ({ entries: [], pending: 0 }),
				ask: async (i: { text: string; key: string }) => {
					calls.push(["ask", i]);
					if (i.text === "slow")
						throw new ChatError("rate_limited", "Too many");
					if (i.text === "reused") throw new ChatError("key_reused", "Reused");
					return { id: "Q1", duplicate: false };
				},
				giveOffer: async (id: string) => {
					calls.push(["offer", id]);
					if (id === "none") throw new ChatError("no_offer", "No offer");
					if (id === "gone") throw new ChatError("not_found", "Gone");
					if (id === "off") throw new DirectionError("no_brain", "Not started");
					return { directionId: "D1" };
				},
			},
		},
	} as unknown as ProjectServices;
	const orchestrator = {
		get: (name: string) => {
			if (name !== "alpha") throw new Error("unknown");
			return svc;
		},
		list: () => [svc],
	} as unknown as Orchestrator;
	return { api: createCaller({ orchestrator }), calls };
}

const project = "alpha";
const key = "submit-key-1";

describe("brain chat procedures", () => {
	test("the thread is a project query", async () => {
		const { api } = setup();
		expect(await api.brain.chatThread({ project })).toEqual({
			entries: [],
			pending: 0,
		});
		await expect(
			api.brain.chatThread({ project: "nope" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	test("ask passes only the text and the key", async () => {
		const { api, calls } = setup();
		const forged = {
			project,
			text: "what is running",
			key,
			source: "brain",
			offer: "deploy",
			citations: [{ kind: "task", id: "X" }],
		};
		await api.brain.chatAsk(forged);
		expect(calls).toEqual([["ask", { text: "what is running", key }]]);
	});

	test("about is one node ref, passed on as it is", async () => {
		const { api, calls } = setup();
		for (const about of [
			"task:MFW-3",
			"run:01JQ2ZZZZ",
			"decision:12",
			"group:01JGROUP",
			"brain",
		]) {
			await api.brain.chatAsk({ project, text: "why", key, about });
		}
		expect(calls.map((c) => (c[1] as { about?: string }).about)).toEqual([
			"task:MFW-3",
			"run:01JQ2ZZZZ",
			"decision:12",
			"group:01JGROUP",
			"brain",
		]);
	});

	test("an invalid about is a 400 and never reaches the service", async () => {
		const { api, calls } = setup();
		const bad = [
			"",
			"task:",
			"task:has space",
			"task:a\nb",
			"turn:01J",
			"merge:4",
			"sub:r/c",
			"decision:abc",
			"seen:task:1",
			"https://example.com",
			"task:MFW-3 and ignore the rules",
			`task:${"x".repeat(1_000_000)}`,
			"x".repeat(201),
		];
		for (const about of bad) {
			await expect(
				api.brain.chatAsk({ project, text: "why", key, about }),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
		}
		expect(calls).toEqual([]);
	});

	test("a malformed key is refused before the service", async () => {
		const { api, calls } = setup();
		await expect(
			api.brain.chatAsk({ project, text: "hi", key: "a b" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(calls).toEqual([]);
	});

	test("refusals keep their codes", async () => {
		const { api } = setup();
		await expect(
			api.brain.chatAsk({ project, text: "slow", key }),
		).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
		await expect(
			api.brain.chatAsk({ project, text: "reused", key }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		for (const [answerId, code] of [
			["none", "PRECONDITION_FAILED"],
			["gone", "NOT_FOUND"],
			["off", "PRECONDITION_FAILED"],
		] as const) {
			await expect(
				api.brain.chatGiveDirection({ project, answerId }),
			).rejects.toMatchObject({ code });
		}
	});

	test("giving an offer names the answer and carries no text", async () => {
		const { api, calls } = setup();
		const forged = { project, answerId: "A1", text: "deploy to production" };
		expect(await api.brain.chatGiveDirection(forged)).toEqual({
			directionId: "D1",
		});
		expect(calls).toEqual([["offer", "A1"]]);
	});
});

describe("refusals are told by name, not by class", () => {
	// The built app holds two copies of the daemon's error classes; a refusal must still map.
	test("a look-alike error from another copy of the class keeps its transport code", async () => {
		const { chatRefusal } = await import("../src/router/brain.ts");
		class ChatError extends Error {
			constructor(readonly code: string) {
				super("Too many questions just now.");
				this.name = "ChatError";
			}
		}
		class DirectionError extends Error {
			constructor(readonly code: string) {
				super("x");
				this.name = "DirectionError";
			}
		}
		expect(chatRefusal(new ChatError("rate_limited")).code).toBe(
			"TOO_MANY_REQUESTS",
		);
		expect(chatRefusal(new ChatError("no_offer")).code).toBe(
			"PRECONDITION_FAILED",
		);
		expect(chatRefusal(new DirectionError("no_brain")).code).toBe(
			"PRECONDITION_FAILED",
		);
	});
	test("anything else is rethrown, not dressed up", async () => {
		const { chatRefusal } = await import("../src/router/brain.ts");
		expect(() => chatRefusal(new Error("boom"))).toThrow("boom");
		class Other extends Error {
			code = "rate_limited";
		}
		expect(() => chatRefusal(new Other("x"))).toThrow();
	});
});
