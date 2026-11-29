import type { AppRouter } from "@mfw/api";
import type { DeskPlan, DeskTask, TaskBody } from "@mfw/daemon/lead/types";
import { QueryClientProvider } from "@tanstack/react-query";
import { createTRPCClient, httpBatchLink } from "@trpc/client";
import { createTRPCOptionsProxy } from "@trpc/tanstack-react-query";
import type { ReactNode } from "react";
import { renderToString } from "react-dom/server";
import SuperJSON from "superjson";
import { makeQueryClient, TRPCProvider } from "../../../lib/trpc";
import { NavToken } from "../../lead/screenTurn";
import { NO_POINTING, PointingContext } from "../../plan/pointing";
import { NOW } from "../../plan/testing";
import { testSplit } from "../../shell/testing";
import { type DeskLayout, DeskLayoutProvider } from "../../shell/useDeskLayout";
import {
	nearInput,
	TaskView,
	type TaskViewProps,
	taskBodyInput,
} from "./TaskScreen";

/**
 * Test support for the task screen: a `lead.task` payload builder (the shape
 * the server serves, schema-valid by default) and a renderer that seeds the
 * query cache the way the screen's own queries are keyed.
 */

export { NOW };

type Over = Partial<Omit<DeskTask, "task">> & {
	task?: Partial<DeskTask["task"]>;
};

export function deskTask(over: Over = {}): DeskTask {
	const { task, ...rest } = over;
	return {
		asOf: NOW,
		task: {
			id: "H-44",
			title: "Retry queue",
			status: "ready",
			type: "implementation",
			priority: "medium",
			size: null,
			state: "wait",
			place: [],
			labels: [],
			owner: null,
			children: 0,
			...task,
		},
		line: {
			text: "Ready. Nothing is working on it yet.",
			claim: "host-observed",
		},
		facts: [
			{
				claim: "host-observed",
				text: "No run has been started for it.",
				quote: null,
			},
		],
		intent: null,
		criteria: { total: 0, met: 0, items: [] },
		checks: { verifier: null, items: [], runId: null },
		deps: { after: [], afterTotal: 0, before: [], beforeTotal: 0 },
		runs: { rows: [], total: 0, failed: 0 },
		steps: { runId: null, rows: [] },
		history: { rows: [], total: 0 },
		hasBody: false,
		...rest,
	};
}

/** A live card: an agent at work, a question it asked, its steps and one run. */
export function liveTask(): DeskTask {
	const owner = {
		runId: "run-live",
		label: "Claude (retry queue)",
		model: "sonnet",
		activity: "working",
	};
	return deskTask({
		task: { status: "in_progress", state: "live", owner },
		line: { text: "An agent is at work on it.", claim: "host-observed" },
		facts: [
			{
				claim: "host-observed",
				text: "A run started 38 minutes ago and has not ended",
				quote: null,
				ref: "run:run-live",
			},
			{
				claim: "host-observed",
				text: "one run so far, none of them failed",
				quote: null,
			},
			{
				claim: "agent-reported",
				text: "The agent is asking",
				quote: "Which database should the log use?",
				ref: "run:run-live",
			},
			{
				claim: "agent-reported",
				text: "The agents report $2.14 spent on its runs",
				quote: null,
			},
		],
		intent: {
			claim: "inference",
			text: "My read",
			quote: "Should land within the hour.",
		},
		steps: {
			runId: "run-live",
			rows: [
				{
					at: NOW - 5000,
					name: "Read",
					detail: "/src/delivery/retry.ts",
					ok: true,
				},
				{
					at: NOW - 4000,
					name: "Edit",
					detail: "/src/delivery/retry.ts",
					ok: true,
				},
				{ at: NOW - 3000, name: "Bash", detail: "bun test", ok: false },
				{ at: NOW - 2000, name: "Bash", detail: "bun test retry", ok: null },
			],
		},
		runs: {
			rows: [
				{
					runId: "run-live",
					label: "Claude (retry queue)",
					model: "sonnet",
					state: "running",
					activity: "working",
					startedAt: NOW - 38 * 60_000,
					finishedAt: null,
					costUsd: 2.14,
					live: true,
					waits: null,
				},
			],
			total: 1,
			failed: 0,
		},
		history: {
			rows: [
				{
					seq: 3,
					at: NOW - 38 * 60_000,
					kind: "moved",
					cause: null,
					from: "ready",
					to: "in_progress",
					by: "host",
					reason: null,
				},
				{
					seq: 1,
					at: NOW - 86_400_000,
					kind: "created",
					cause: null,
					from: null,
					to: null,
					by: "owner",
					reason: null,
				},
			],
			total: 2,
		},
		hasBody: true,
	});
}

export const layout = (phone: boolean): DeskLayout => ({
	lean: false,
	choice: "auto",
	toggleLean: () => {},
	setLean: () => {},
	phone,
	sheetOpen: false,
	setSheetOpen: () => {},
	quiet: new NavToken(),
	split: testSplit(),
});

export interface RenderSeed {
	phone?: boolean;
	ask?: (ref: string) => void;
	near?: DeskPlan;
	body?: TaskBody;
	props?: Partial<TaskViewProps>;
	wrap?: (children: ReactNode) => ReactNode;
}

/** Render a card through the real view with the queries it makes seeded. */
export function renderTask(data: DeskTask, seed: RenderSeed = {}): string {
	const client = createTRPCClient<AppRouter>({
		links: [
			httpBatchLink({
				transformer: SuperJSON,
				url: "http://localhost/api/trpc",
			}),
		],
	});
	const queryClient = makeQueryClient();
	const trpc = createTRPCOptionsProxy({ client, queryClient });
	if (seed.near)
		queryClient.setQueryData(
			trpc.lead.plan.queryKey(nearInput("harbor", data.task.id)),
			seed.near,
		);
	if (seed.body)
		queryClient.setQueryData(
			trpc.lead.taskBody.queryKey(taskBodyInput("harbor", data.task.id)),
			seed.body,
		);
	const view = (
		<TaskView
			project="harbor"
			data={data}
			navigate={() => {}}
			{...seed.props}
		/>
	);
	const html = renderToString(
		<QueryClientProvider client={queryClient}>
			<TRPCProvider trpcClient={client} queryClient={queryClient}>
				<DeskLayoutProvider value={layout(seed.phone ?? false)}>
					<PointingContext.Provider
						value={seed.ask ? { ...NO_POINTING, ask: seed.ask } : NO_POINTING}
					>
						{seed.wrap ? seed.wrap(view) : view}
					</PointingContext.Provider>
				</DeskLayoutProvider>
			</TRPCProvider>
		</QueryClientProvider>,
	);
	// React separates adjacent text nodes with comments; they are not content.
	return html.replace(/<!-- -->/g, "");
}
