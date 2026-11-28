import { describe, expect, test } from "bun:test";
import type { AppRouter } from "@mfw/api";
import { QueryClient } from "@tanstack/react-query";
import { createTRPCClient } from "@trpc/client";
import { createTRPCOptionsProxy } from "@trpc/tanstack-react-query";
import { applyEvent } from "./live";

/**
 * The review screen offers what the merge job and the task still allow, so
 * every event that can change either reads its bundle again.
 */

const EVENTS: [string, object, string?][] = [
	["merge.progress", { state: "queued" }],
	["merge.progress", { state: "merging" }],
	["merge.completed", { sha: "a", target: "trunk" }],
	[
		"merge.cancelled",
		{ target: "trunk", cause: "moved", by: "host", reason: "" },
	],
	["merge.deferred", { reason: "dirty" }],
	["merge.parked", { target: "trunk", kind: "conflict", reason: "" }],
	["merge.retried", { target: "trunk" }],
	["merge.abandoned", { target: "trunk" }],
	["merge.moved_while_landing", { from: "ready" }],
	["task.status_changed", { from: "review", to: "done" }],
	["task.edited", { source: "api", fields: ["title"], rev: 2 }],
	["task.claimed", { runId: "r" }],
	["task.claim_released", { runId: "r" }],
	["run.state_changed", { from: "merging", to: "completed" }],
	["brain.action", { actionId: "a", tool: "host_merge", status: "held" }],
	["main.red", {}],
	["main.green", {}],
];

test("a landed job's closing reads the task again with the decision", () => {
	const queryClient = new QueryClient();
	const trpc = createTRPCOptionsProxy<AppRouter>({
		client: createTRPCClient<AppRouter>({ links: [] }),
		queryClient,
	});
	const keys = [
		trpc.review.bundle.queryKey({ project: "demo", taskId: "MFW-1" }),
		trpc.tasks.get.queryKey({ project: "demo", id: "MFW-1" }),
	] as readonly (readonly unknown[])[];
	for (const key of keys) queryClient.setQueryData(key, {});
	applyEvent(queryClient, trpc, {
		project: "demo",
		event: {
			type: "merge.progress",
			payload: { state: "closed" },
			taskId: "MFW-1",
			runId: "r",
			seq: 1,
			ts: Date.now(),
		} as never,
	});
	expect(keys.map((k) => queryClient.getQueryState(k)?.isInvalidated)).toEqual([
		true,
		true,
	]);
	queryClient.clear();
});

describe("the review screen follows live events", () => {
	test.each(EVENTS)("%s %j", (type, payload) => {
		const queryClient = new QueryClient();
		const trpc = createTRPCOptionsProxy<AppRouter>({
			client: createTRPCClient<AppRouter>({ links: [] }),
			queryClient,
		});
		const mine = trpc.review.bundle.queryKey({
			project: "demo",
			taskId: "MFW-1",
		});
		const merges = trpc.review.activeMerges.queryKey({ project: "demo" });
		const elsewhere = trpc.review.bundle.queryKey({
			project: "other",
			taskId: "MFW-1",
		});
		for (const key of [mine, merges, elsewhere])
			queryClient.setQueryData(key as readonly unknown[], {});
		const taskless = type.startsWith("main.");
		applyEvent(queryClient, trpc, {
			project: "demo",
			event: {
				type,
				payload,
				...(taskless ? {} : { taskId: "MFW-1" }),
				runId: "r",
				seq: 1,
				ts: Date.now(),
			} as never,
		});
		const stale = (key: readonly unknown[]) =>
			queryClient.getQueryState(key)?.isInvalidated;
		expect([stale(mine), stale(merges), stale(elsewhere)]).toEqual([
			true,
			true,
			false,
		]);
		queryClient.clear();
	});
});
