import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
	HOSTILE,
	hostileString,
	mulberry32,
} from "../../../../packages/daemon/test/support/hostile";
import {
	afterLeadHold,
	afterRunPause,
	ownerHolds,
	replanFailure,
	taskStillHeld,
} from "../lib/holds";
import { isOverBudget } from "../lib/over-budget";
import { makeQueryClient } from "../lib/trpc";
import {
	type AskingStart,
	askedByResult,
	OverBudgetConfirm,
} from "./OverBudgetConfirm";

const refused = { data: { domainError: "OverBudgetError" } };
const other = { data: { domainError: "GlobalStopError" } };

const QUESTION = "This budget is over its limit. Run anyway?";
const EXPLAINED =
	"Nothing was started. mfw starts nothing on this limit by itself; this run starts only if you say so. It still asks if it reaches its own cap.";

/** What the confirm draws, and what pressing its button sends (null: nothing is asked). */
function shown<V extends object>(start: Omit<AskingStart<V>, "mutate">) {
	const sent: (V & { overBudget: true })[] = [];
	const props = OverBudgetConfirm({
		start: { ...start, mutate: (v: V & { overBudget: true }) => sent.push(v) },
	}).props as {
		open: boolean;
		title: unknown;
		description: unknown;
		confirmLabel: unknown;
		onConfirm: () => void;
	};
	props.onConfirm();
	return { ...props, sends: sent[0] ?? null };
}

const asked = <V extends object>(error: unknown, variables: V | undefined) =>
	shown({ error, variables, isPending: false, reset: () => {} });

describe("the confirm of a start past a spending limit", () => {
	test("asks in these words", () => {
		expect(asked(refused, {})).toMatchObject({
			open: true,
			title: QUESTION,
			description: EXPLAINED,
			confirmLabel: "Run anyway",
		});
	});

	test("only the daemon's over-budget refusal is asked about, and the same start is sent again, confirmed", () => {
		const input = { project: "p", taskId: "T-1" };
		expect(asked(refused, input).sends).toEqual({
			...input,
			overBudget: true,
		});
		for (const error of [
			null,
			undefined,
			other,
			new Error("x"),
			{ data: null },
		])
			expect(asked(error, input)).toMatchObject({ open: false, sends: null });
		expect(asked(refused, undefined)).toMatchObject({
			open: false,
			sends: null,
		});
		expect(isOverBudget(refused)).toBe(true);
	});

	test("no word of the error or of the start reaches the confirm, whatever they hold", () => {
		const rng = mulberry32(20261128);
		const strings = [
			...HOSTILE.map(([, s]) => s),
			...Array.from({ length: 300 }, () => hostileString(rng)),
		];
		for (const h of strings) {
			const out = asked(
				{ message: h, data: { domainError: "OverBudgetError", fix: h } },
				{ project: h, taskId: h, prompt: h, label: h },
			);
			expect([out.title, out.description, out.confirmLabel]).toEqual([
				QUESTION,
				EXPLAINED,
				"Run anyway",
			]);
		}
	});

	test("no value the server sends reaches a sentence about holds", () => {
		const h = "HOSTILE-WORDS";
		for (const said of [
			afterLeadHold(false, [h as never]),
			afterLeadHold(true, [h as never]),
			taskStillHeld([h as never]) ?? "",
			replanFailure(h as never) ?? "",
		])
			expect(said).not.toContain(h);
	});

	test("the refusal of an asking button raises no error toast; every other failure still does", async () => {
		const toasts: unknown[] = [];
		const client = makeQueryClient({
			onMutationError: (error) => toasts.push(error),
		});
		const fail = (error: unknown, asksOverBudget: boolean) =>
			client
				.getMutationCache()
				.build(client, {
					mutationFn: async () => {
						throw error;
					},
					meta: { asksOverBudget },
				})
				.execute(undefined)
				.catch(() => {});
		await fail(refused, true);
		expect(toasts).toEqual([]);
		await fail(other, true);
		await fail(refused, false);
		expect(toasts).toEqual([other, refused]);
	});

	/** A new button that starts a run must ask too. */
	test("every screen that starts a run asks", async () => {
		const src = join(import.meta.dir, "..");
		const starts =
			/trpc\.(runs\.start[A-Za-z]+|sessions\.start|runs\.reroute|groups\.addAttempt|brain\.override)\.mutationOptions/g;
		/** Where a mutation built in one file is asked about in others. */
		const askedIn: Record<string, string[]> = {
			"features/agents/useNodeActions.tsx": [
				"features/agents/RunMoves.tsx",
				"features/inspector/GroupCompare.tsx",
			],
		};
		const found: string[] = [];
		for await (const file of new Bun.Glob("**/*.tsx").scan(src)) {
			if (file.includes(".test.")) continue;
			const text = await readFile(join(src, file), "utf8");
			const count = text.match(starts)?.length ?? 0;
			if (count === 0) continue;
			found.push(file);
			expect(
				text.match(/asksOverBudget: true/g)?.length ?? 0,
				file,
			).toBeGreaterThanOrEqual(count);
			for (const asker of askedIn[file] ?? [file])
				expect(await readFile(join(src, asker), "utf8"), asker).toContain(
					"<OverBudgetConfirm",
				);
		}
		expect(found.sort()).toEqual([
			"features/agents/useNodeActions.tsx",
			"features/board/SeedRuns.tsx",
			"features/inspector/OverrideDialog.tsx",
			"features/sessions/SessionCard.tsx",
			"features/tasks/TaskPage.tsx",
		]);
	});

	test("the old clarify dialog asks about a refused re-plan with the same confirm, and shows no daemon words", async () => {
		const src = join(import.meta.dir, "..");
		const dialog = await readFile(
			join(src, "features/clarify/ClarifyDialog.tsx"),
			"utf8",
		);
		const inline = await readFile(
			join(src, "features/clarify/AnswerBox.tsx"),
			"utf8",
		);
		expect(dialog).toContain("<OverBudgetConfirm");
		expect(dialog).toContain('result.continuation.reason === "over_budget"');
		for (const text of [dialog, inline]) {
			expect(text).toContain("replanFailure(result.continuation.reason)");
			expect(text).not.toContain("continuation.message");
		}
		const start = askedByResult(true, {
			variables: { runId: "r" },
			isPending: false,
			mutate: () => {},
			reset: () => {},
		});
		expect(shown(start).sends).toEqual({ runId: "r", overBudget: true });
		expect(askedByResult(false, start).error).toBeNull();
	});
});

describe("what the owner is told after a resume", () => {
	test("the lead's: back, or still at a limit", () => {
		expect(afterLeadHold(false, [])).toBe("Back on it.");
		expect(afterLeadHold(false, ["budget"])).toBe(
			"Your pause is lifted. I’m still paused at a spending limit: answer its note.",
		);
		expect(ownerHolds(["budget"])).toBe(false);
		expect(ownerHolds(["owner", "budget"])).toBe(true);
	});

	test("a run's Pause says plainly that the task is held, and only when there is one", () => {
		expect(afterRunPause(true)).toBe(
			"Paused. Nothing else starts on this task until you resume.",
		);
		expect(afterRunPause(false)).toBe(
			"Stopped. This run belongs to no task, so there is nothing to hold.",
		);
	});

	test("a task's: every hold that is left is named", () => {
		expect(taskStillHeld([])).toBeNull();
		expect(taskStillHeld(["pause", "spending"])).toBe(
			"Your pause is lifted. It is still on hold: the lead paused it, and a run of it waits at a spending limit.",
		);
	});

	test("no re-plan sentence carries anything but the host's words", () => {
		for (const reason of ["over_budget", "spending_limit", "launch"] as const)
			expect(replanFailure(reason)).toContain("Your answers are saved");
	});
});
