/**
 * Every screen that says what an open run is doing reads again when that can
 * change. Each is asked through the very code its live listener runs, and every
 * run event the schema has must be placed here first, so a new one cannot be
 * left off a list in silence.
 */
import { describe, expect, test } from "bun:test";
import type { AppRouter } from "@mfw/api";
import { EventSchema } from "@mfw/core/events";
import { RUN_PHASE_EVENTS } from "@mfw/daemon/lead/run-phase";
import { QueryClient, type QueryKey } from "@tanstack/react-query";
import { createTRPCClient } from "@trpc/client";
import { createTRPCOptionsProxy } from "@trpc/tanstack-react-query";
import { applyEvent } from "../lib/live";
import { BeatMapper } from "./plan/beats";
import { taskScreenReads } from "./screens/task/taskView";

/**
 * `phase`: the event can move a run to another of the phases the desk says
 * (`runPhase`). `detail`: it changes something of a run, never its phase.
 */
const RUN_EVENTS: Record<string, "phase" | "detail"> = {
	"run.started": "phase",
	"run.state_changed": "phase",
	"run.waiting": "phase",
	"run.wait_over": "phase",
	"run.activity_changed": "detail",
	"run.usage_sampled": "detail",
	"run.subagents_changed": "detail",
	"run.scope_changed": "detail",
	"run.egress_budget_exceeded": "detail",
	"run.wip_archived": "detail",
	"run.finalize_step": "detail",
	"run.settled": "detail",
	"run.group_changed": "detail",
};

const PAYLOADS: Record<string, object> = {
	"run.started": { taskId: "T-1", model: "m", kind: "task" },
	"run.state_changed": { from: "running", to: "finalizing" },
	"run.waiting": { step: "critic", on: "codex_login", holder: "task" },
	"run.wait_over": { step: "critic", on: "codex_login" },
};

const event = (type: string, taskId: string | null = "T-1") =>
	({
		type,
		runId: "01RUN",
		...(taskId ? { taskId } : {}),
		payload: PAYLOADS[type] ?? {},
		seq: 1,
		ts: 1,
	}) as never;

const trpcWith = (queryClient: QueryClient) =>
	createTRPCOptionsProxy<AppRouter>({
		client: createTRPCClient<AppRouter>({ links: [] }),
		queryClient,
	});

/** Whether the live channel's own rule makes the query under `key` be read again. */
function readAgain(
	type: string,
	key: (t: ReturnType<typeof trpcWith>) => QueryKey,
) {
	const queryClient = new QueryClient();
	const trpc = trpcWith(queryClient);
	const queryKey = key(trpc);
	queryClient.setQueryData(queryKey, [] as never);
	applyEvent(queryClient, trpc, { project: "demo", event: event(type) });
	const again = queryClient.getQueryState(queryKey)?.isInvalidated === true;
	queryClient.clear();
	return again;
}

describe("every run event is placed", () => {
	test("none is missing from the table above", () => {
		const inSchema = EventSchema.options
			.map((o) => o.shape.type.value as string)
			.filter((t) => t.startsWith("run."))
			.sort();
		expect(Object.keys(RUN_EVENTS).sort()).toEqual(inSchema);
	});

	test("the ones that change a phase are the ones the screens are told of", () => {
		expect([...RUN_PHASE_EVENTS].sort() as string[]).toEqual(
			[
				...Object.keys(RUN_EVENTS).filter((t) => RUN_EVENTS[t] === "phase"),
				// Not a run event, and it moves one: a refused landing may now be
				// stuck.
				"merge.deferred",
			].sort(),
		);
	});
});

describe("a landing refused again", () => {
	const deferred = () =>
		({
			type: "merge.deferred",
			taskId: "T-1",
			payload: { reason: "refused" },
			seq: 1,
			ts: 1,
		}) as never;

	test("is read again wherever a run's phase is said", () => {
		expect(new BeatMapper().react(deferred()).refetch).toBe(true);
		expect(taskScreenReads(deferred(), "T-1")).toEqual({
			card: true,
			near: true,
		});
		for (const key of [
			(t: ReturnType<typeof trpcWith>) => t.runs.active.queryKey(),
			(t: ReturnType<typeof trpcWith>) => t.inbox.list.queryKey(),
		]) {
			const queryClient = new QueryClient();
			const trpc = trpcWith(queryClient);
			queryClient.setQueryData(key(trpc), [] as never);
			let reads = 0;
			applyEvent(
				queryClient,
				trpc,
				{ project: "demo", event: deferred() },
				{ invalidate: () => reads++ },
			);
			expect(reads).toBeGreaterThan(0);
		}
		expect(readAgain("merge.deferred", (t) => t.runs.active.queryKey())).toBe(
			true,
		);
	});
});

describe.each(
	Object.keys(RUN_EVENTS).filter((t) => RUN_EVENTS[t] === "phase"),
)("on %s", (type) => {
	test("the plan's map is read again", () => {
		expect(new BeatMapper().react(event(type)).refetch).toBe(true);
	});

	test("the task screen reads its card again, and the map of the cards near it", () => {
		expect(taskScreenReads(event(type), "T-1")).toEqual({
			card: true,
			near: true,
		});
		// A neighbour's run moves that neighbour on the map.
		expect(taskScreenReads(event(type, "T-2"), "T-1").near).toBe(true);
	});

	test("the agents at work and the run page are read again", () => {
		expect(readAgain(type, (t) => t.runs.active.queryKey())).toBe(true);
		const run = { project: "demo", runId: "01RUN" };
		expect(readAgain(type, (t) => t.runs.get.queryKey(run))).toBe(true);
		expect(readAgain(type, (t) => t.runs.steps.queryKey(run))).toBe(true);
	});

	// The glance (the home desk, the lead's words and face) follows any batch
	// of reads the channel makes, so it is enough that the rule makes one.
	test("the desk's glance follows", () => {
		const queryClient = new QueryClient();
		let reads = 0;
		applyEvent(
			queryClient,
			trpcWith(queryClient),
			{ project: "demo", event: event(type) },
			{ invalidate: () => reads++ },
		);
		expect(reads).toBeGreaterThan(0);
	});
});

describe("a wait for the codex login changes the owner's notes", () => {
	test.each([
		"run.waiting",
		"run.wait_over",
		"run.state_changed",
		"brain.waiting",
	])("%s reads them again", (type) => {
		expect(readAgain(type, (t) => t.inbox.list.queryKey())).toBe(true);
	});

	test("brain.waiting reads the lead's session again", () => {
		expect(
			readAgain("brain.waiting", (t) =>
				t.brain.session.queryKey({ project: "demo" }),
			),
		).toBe(true);
	});
});
