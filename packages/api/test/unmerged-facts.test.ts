import { describe, expect, test } from "bun:test";
import { TaskUnmergedError } from "@mfw/daemon/lifecycle";
import { getTRPCErrorFromUnknown } from "@trpc/server";
import { getErrorShape } from "@trpc/server/unstable-core-do-not-import";
import { appRouter } from "../src/root.ts";

const unmerged = {
	runId: "01M891VE4BKFYWVPE6548N9MZD",
	branch: "mfw/01M891VE4BKFYWVPE6548N9MZD",
	baseSha: "1".repeat(40),
	tip: "2".repeat(40),
	workspacePath: "/srv/mfw-data/workspaces/01M891VE4BKFYWVPE6548N9MZD/tree",
	ahead: 2,
	integrationBranch: "main",
};

const dataOf = (cause: Error) =>
	getErrorShape({
		config: appRouter._def._config,
		error: getTRPCErrorFromUnknown(cause),
		type: "mutation",
		path: "tasks.move",
		input: undefined,
		ctx: undefined,
	}).data as unknown as Record<string, unknown>;

describe("a refused close tells a screen facts, not ids", () => {
	test.each([
		[unmerged, { unreadable: false, commits: 2, target: "main" }],
		[
			{ ...unmerged, ahead: 0, tip: "", unreadable: "validation" },
			{ unreadable: true, commits: 0, target: "main" },
		],
	])("%#", (state, facts) => {
		const data = dataOf(new TaskUnmergedError("MFW-7", state));
		expect(data.unmerged).toEqual(facts);
		expect(JSON.stringify(data.unmerged)).not.toMatch(/01M891|\/srv\//);
	});

	test("any other refusal carries none", () => {
		expect(dataOf(new Error("boom")).unmerged).toBeNull();
	});
});
