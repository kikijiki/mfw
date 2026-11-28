import { describe, expect, test } from "bun:test";
import type { AppRouter } from "@mfw/api";
import { QueryClientProvider } from "@tanstack/react-query";
import { createTRPCClient, httpBatchLink } from "@trpc/client";
import { createTRPCOptionsProxy } from "@trpc/tanstack-react-query";
import { renderToString } from "react-dom/server";
import SuperJSON from "superjson";

import { makeQueryClient, TRPCProvider } from "../../lib/trpc";
import { ApprovalHint, EDIT_KEEPS_APPROVAL } from "./ApprovalHint";

function render(status: string, waiting: string[]): string {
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
	queryClient.setQueryData(
		trpc.review.activeMerges.queryKey({ project: "demo" }),
		waiting.map((taskId) => ({ taskId, state: "queued" as const })),
	);
	return renderToString(
		<QueryClientProvider client={queryClient}>
			<TRPCProvider trpcClient={client} queryClient={queryClient}>
				<ApprovalHint project="demo" taskId="MFW-1" status={status} />
			</TRPCProvider>
		</QueryClientProvider>,
	);
}

describe("the editor's approval hint", () => {
	test("shows for a task in review whose merge waits", () => {
		expect(render("review", ["MFW-1"])).toContain(EDIT_KEEPS_APPROVAL);
	});

	test.each([
		["no merge waits", "review", []],
		["another task's merge waits", "review", ["MFW-2"]],
		["the task left review", "ready", ["MFW-1"]],
	])("says nothing when %s", (_name, status, waiting) => {
		expect(render(status, waiting as string[])).toBe("");
	});
});
