import { describe, expect, test } from "bun:test";
import { readLandingChecks } from "../src/landing-checks.ts";
import {
	approvalStillHolds,
	type MergeApproval,
	readMergeApproval,
} from "../src/merge-approval.ts";

/** A saved plan the queue cannot run exactly as written is no plan at all. */
const withChecks = (checks: unknown) => ({
	plan: { verifier: "deterministic", checks },
	prefix: null,
});

const MALFORMED: [string, unknown][] = [
	["nothing", null],
	["a string", "run: true"],
	["no prefix", { plan: null }],
	["a prefix that is not text", { plan: null, prefix: 4 }],
	["no plan field", { prefix: null }],
	["a plan that is text", { plan: "true", prefix: null }],
	["no list of checks", withChecks(undefined)],
	["checks that are not a list", withChecks({ run: "true" })],
	["an empty list", withChecks([])],
	["a null check", withChecks([null])],
	["a check that is text", withChecks(["true"])],
	["an unknown check", withChecks([{ shell: "true" }])],
	["a command that is not text", withChecks([{ run: true, expect_exit: 0 }])],
	["an empty command", withChecks([{ run: "", expect_exit: 0 }])],
	["no exit code", withChecks([{ run: "true" }])],
	[
		"an exit code that is text",
		withChecks([{ run: "true", expect_exit: "0" }]),
	],
	["files that are not a list", withChecks([{ files_exist: "README.md" }])],
	["no files", withChecks([{ files_exist: [] }])],
	["a file that is not text", withChecks([{ files_exist: [1] }])],
	[
		"a diff flag that is not a yes or no",
		withChecks([{ diff_against_base: 1 }]),
	],
	[
		"a timeout that is not a positive number",
		withChecks([{ run: "true", expect_exit: 0, timeout: -1 }]),
	],
	[
		"one good check beside a broken one",
		withChecks([
			{ run: "true", expect_exit: 0 },
			{ run: 1, expect_exit: 0 },
		]),
	],
];

describe("a saved set of checks", () => {
	test.each(MALFORMED)("%s is not read", (_name, value) => {
		expect(readLandingChecks(value)).toBeNull();
	});

	test("every kind of well formed check is read as saved", () => {
		const saved = {
			plan: {
				verifier: "deterministic",
				checks: [
					{ run: "bun test", expect_exit: 0, timeout: 60 },
					{ files_exist: ["README.md"] },
					{ diff_against_base: true },
				],
			},
			prefix: "nix develop -c",
		};
		expect(readLandingChecks(saved)).toEqual(saved as never);
		expect(readLandingChecks({ plan: null, prefix: null })).toEqual({
			plan: null,
			prefix: null,
		});
	});
});

describe("an approval with no checks that can be run", () => {
	const job = { runId: "r", taskId: "T-1", verifiedSha: "c" };
	const evidence = (approval: MergeApproval | null) => ({
		approval,
		policies: [],
		run: { kind: "task" as const, verifiedSha: "c", holder: "r" },
		newerRunId: null,
	});
	const task = {
		status: "review" as const,
		claimedByGroupId: null,
		card: null,
		substance: "s",
		checks: { plan: null, prefix: null },
		taskPlan: null,
	};
	const recorded = (checks: unknown) =>
		readMergeApproval({
			by: "owner:review",
			runId: "r",
			commit: "c",
			verified: true,
			checks,
			policies: [],
		});

	test.each(MALFORMED)("holds nothing: %s", (_name, saved) => {
		const approval = recorded(saved);
		expect(approval?.checks).toBeNull();
		expect(approvalStillHolds(job, task, evidence(approval))).toEqual({
			holds: false,
			cause: "checks_unrecorded",
		});
	});

	test("nor does a job with no approval record at all", () => {
		expect(approvalStillHolds(job, task, evidence(null))).toEqual({
			holds: false,
			cause: "checks_unrecorded",
		});
	});

	test("not even a repair's job, which answers only for its commit", () => {
		const repair = {
			...evidence(null),
			run: { kind: "repair" as const, verifiedSha: "c", holder: "r" },
		};
		expect(approvalStillHolds(job, null, repair)).toEqual({
			holds: false,
			cause: "checks_unrecorded",
		});
	});
});
