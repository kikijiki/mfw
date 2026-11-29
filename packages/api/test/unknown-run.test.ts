import { describe, expect, test } from "bun:test";
import type { Orchestrator, ProjectServices } from "@mfw/daemon/services";
import { createCaller } from "../src/root.ts";

/** A call about a run the project does not record is 404 with a plain sentence, not a server fault. */

const svc = {
	name: "alpha",
	registry: { get: async () => null },
} as unknown as ProjectServices;
const caller = createCaller({
	orchestrator: {
		list: () => [svc],
		get: () => svc,
	} as unknown as Orchestrator,
});
const input = { project: "alpha", runId: "R1" };

describe("a call about an unknown run", () => {
	for (const [name, call] of [
		["stop", () => caller.runs.stop(input)],
		["pause", () => caller.runs.pause(input)],
		["discard", () => caller.runs.discard(input)],
		["steer", () => caller.runs.steer({ ...input, message: "x" })],
		["endRemoteUnconfirmed", () => caller.runs.endRemoteUnconfirmed(input)],
		["confirmRemoteGone", () => caller.runs.confirmRemoteGone(input)],
	] as const)
		test(`runs.${name} answers that the run is gone`, async () => {
			await expect(call()).rejects.toMatchObject({
				code: "NOT_FOUND",
				message: "That run is gone.",
			});
		});
});
