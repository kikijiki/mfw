import { describe, expect, test } from "bun:test";
import { PLAIN } from "@mfw/daemon/lead/plain-errors";
import type { Orchestrator, ProjectServices } from "@mfw/daemon/services";
import { createCaller } from "../src/root.ts";

/**
 * Every refusal a desk note can run into is a typed 4xx in the host's own
 * words, never a 500: here the engine's plain errors for a tool approval
 * (`runs.respondApproval`). `brain.resolveDecision` is covered at its throw
 * sites (`daemon/test/dev-env-card.test.ts`) and in `brain.test.ts`, the merge
 * notes (`review.mergeJob`) in `brain.test.ts`.
 */

const make = (error: Error) => {
	const svc = {
		name: "alpha",
		engine: {
			respondApproval: async () => {
				throw error;
			},
		},
	} as unknown as ProjectServices;
	return createCaller({
		orchestrator: {
			list: () => [svc],
			get: () => svc,
		} as unknown as Orchestrator,
	});
};

const RUN = "01M891VE4BKFYWVPE6548N9MZD";
const call = (api: ReturnType<typeof make>) =>
	api.runs.respondApproval({
		project: "alpha",
		runId: RUN,
		requestId: "req-1",
		decision: "accept",
	});

describe("runs.respondApproval: the engine's refusals are typed, in plain words", () => {
	const table: [string, string, string, string][] = [
		["no such run", `unknown run ${RUN}`, "NOT_FOUND", PLAIN.runGone],
		["the run ended", "run is not live", "CONFLICT", PLAIN.runNotLive],
		[
			"the driver cannot take it",
			"this run's driver cannot resolve approvals",
			"BAD_REQUEST",
			PLAIN.approvalUnsupported,
		],
		[
			"already answered",
			"approval 'req-1' is not pending",
			"CONFLICT",
			PLAIN.approvalNotWaiting,
		],
	];
	for (const [name, thrown, code, message] of table)
		test(`${name} is ${code}`, async () => {
			const rejected = await call(make(new Error(thrown))).catch((e) => e);
			expect(rejected.code).toBe(code);
			expect(rejected.message).toBe(message);
			expect(rejected.message).not.toMatch(/req-1|01M891/);
		});

	test("a real fault is still a server error", async () => {
		await expect(call(make(new Error("disk full")))).rejects.toMatchObject({
			code: "INTERNAL_SERVER_ERROR",
		});
	});
});
