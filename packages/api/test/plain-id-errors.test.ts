import { describe, expect, test } from "bun:test";
import {
	ClarificationConflictError,
	ClarificationContinuationClaimedError,
	NotFoundError,
} from "@mfw/daemon/clarify";
import { PLAIN, PLAIN_SENTENCES } from "@mfw/daemon/lead/plain-errors";
import type { Orchestrator, ProjectServices } from "@mfw/daemon/services";
import { createCaller } from "../src/root.ts";

/**
 * `clarify.answer`, `clarify.archiveDraft` and every "no such project" answer
 * in the host's own sentences: no run id, task id or project name comes back
 * in the message, and the code says what kind of refusal it is.
 */

const RUN = "01M891VE4BKFYWVPE6548N9MZD";

function api(over: {
	answer?: () => Promise<never>;
	clarification?: unknown;
	taskId?: string | null;
	task?: unknown;
	release?: unknown;
}) {
	const svc = {
		name: "alpha",
		clarify: {
			answer: over.answer,
			get: async () => over.clarification ?? null,
			list: async () => [],
		},
		registry: {
			get: async () => ({ id: RUN, taskId: over.taskId ?? null }),
		},
		tasks: {
			get: async () => over.task ?? null,
			release: async () => over.release ?? null,
		},
	} as unknown as ProjectServices;
	return createCaller({
		orchestrator: {
			list: () => [svc],
			get: (name: string) => {
				if (name !== "alpha") throw new Error(`unknown project '${name}'`);
				return svc;
			},
		} as unknown as Orchestrator,
	});
}

const refusal = async (p: Promise<unknown>) => {
	const e = await p.then(
		() => null,
		(x) => x as { code: string; message: string },
	);
	if (!e) throw new Error("nothing was refused");
	expect([e.message, PLAIN_SENTENCES.has(e.message)]).toEqual([
		e.message,
		true,
	]);
	expect(e.message).not.toMatch(/01M891|MFW-7|zzz/);
	return [e.code, e.message];
};

const thrown = (error: Error) => async (): Promise<never> => {
	throw error;
};

describe("clarify.answer", () => {
	for (const [name, error, code, message] of [
		[
			"questions that are gone",
			new NotFoundError(`unknown clarification ${RUN}`),
			"NOT_FOUND",
			PLAIN.questionGone,
		],
		[
			"questions that changed",
			new ClarificationConflictError(RUN),
			"CONFLICT",
			PLAIN.questionChanged,
		],
		[
			"answers already being acted on",
			new ClarificationContinuationClaimedError(RUN),
			"PRECONDITION_FAILED",
			PLAIN.questionTaken,
		],
	] as const)
		test(`${name} is ${code}`, async () => {
			expect(
				await refusal(
					api({ answer: thrown(error) }).clarify.answer({
						project: "alpha",
						runId: RUN,
						answers: [{ index: 0, answer: "yes" }],
					}),
				),
			).toEqual([code, message]);
		});
});

describe("clarify.archiveDraft", () => {
	const open = { runId: RUN, resolvedAt: null };
	const archive = (over: Parameters<typeof api>[0]) =>
		refusal(api(over).clarify.archiveDraft({ project: "alpha", runId: RUN }));

	test("questions that are gone", async () => {
		expect(await archive({})).toEqual(["NOT_FOUND", PLAIN.questionGone]);
	});
	test("a draft that is gone", async () => {
		expect(await archive({ clarification: open, taskId: "MFW-7" })).toEqual([
			"NOT_FOUND",
			PLAIN.taskGone,
		]);
	});
	test("a task that is no longer a draft", async () => {
		expect(
			await archive({
				clarification: open,
				taskId: "MFW-7",
				task: { id: "MFW-7", status: "ready" },
			}),
		).toEqual(["PRECONDITION_FAILED", PLAIN.notDraft]);
	});
	test("a draft that started expanding", async () => {
		expect(
			await archive({
				clarification: open,
				taskId: "MFW-7",
				task: { id: "MFW-7", status: "draft" },
			}),
		).toEqual(["PRECONDITION_FAILED", PLAIN.taskClaimed]);
	});
});

describe("a project that is not there", () => {
	for (const [name, call] of [
		[
			"a project procedure",
			(a: ReturnType<typeof api>) => a.clarify.list({ project: "zzz" }),
		],
		[
			"stats.outcomes",
			(a: ReturnType<typeof api>) => a.stats.outcomes({ project: "zzz" }),
		],
		[
			"stats.reviewers",
			(a: ReturnType<typeof api>) => a.stats.reviewers({ project: "zzz" }),
		],
		[
			"lead.spend",
			(a: ReturnType<typeof api>) =>
				a.lead.spend({ project: "zzz", tzOffsetMinutes: 0 }),
		],
		[
			"lead.markSeen",
			(a: ReturnType<typeof api>) =>
				a.lead.markSeen({ project: "zzz", seq: 1 }),
		],
	] as const)
		test(name, async () => {
			expect(await refusal(call(api({})))).toEqual([
				"NOT_FOUND",
				PLAIN.projectUnknown,
			]);
		});
});
