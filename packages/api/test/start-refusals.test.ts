import { describe, expect, test } from "bun:test";
import { DispatchPreflightError } from "@mfw/daemon/dispatch-preflight";
import { AdmissionHeldError } from "@mfw/daemon/project-dispatch-admission";
import { DispatchStoppedError } from "@mfw/daemon/run-engine";
import type { Orchestrator, ProjectServices } from "@mfw/daemon/services";
import {
	OverBudgetError,
	ProviderHeldError,
	TaskPausedError,
} from "@mfw/daemon/spend-gate";
import { createCaller } from "../src/root.ts";

/**
 * Every way a start is refused reaches the caller as a refusal it can act on,
 * by name, never as a server failure.
 */

function refusing(error: Error) {
	const svc = {
		name: "alpha",
		engine: {
			startTask: async () => {
				throw error;
			},
		},
	} as unknown as ProjectServices;
	const orchestrator = {
		list: () => [svc],
		get: () => svc,
	} as unknown as Orchestrator;
	return createCaller({ orchestrator });
}

describe("a refused start", () => {
	test.each([
		new OverBudgetError(),
		new TaskPausedError("T-1"),
		new ProviderHeldError("T-1", {
			key: "claude-cli",
			until: 0,
			reason: "budget",
		}),
		new DispatchStoppedError("stopped by the owner"),
		new DispatchPreflightError("sandbox_role_unavailable", ["x"], "no role"),
		// What task admission makes of a preflight refusal on a grouped start.
		new AdmissionHeldError(
			"T-1",
			"project",
			["no systemd user manager"],
			"host_unsupported",
			"autonomous runs need a working sandbox",
		),
	])("$name is a precondition that failed", async (error) => {
		await expect(
			refusing(error).runs.startTask({ project: "alpha", taskId: "T-1" }),
		).rejects.toMatchObject({
			code: "PRECONDITION_FAILED",
			message: error.message,
		});
	});
});
