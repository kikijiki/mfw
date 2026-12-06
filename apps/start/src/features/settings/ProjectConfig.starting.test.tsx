/**
 * The desk's settings while mfw is starting. A save sent then is refused and
 * the settings are read again, which is refused too: the form that was already
 * read, with what was typed in it, stays.
 */

import { describe, expect, test } from "bun:test";
import type { AppRouter } from "@mfw/api";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterContextProvider,
} from "@tanstack/react-router";
import { createTRPCClient, httpBatchLink, TRPCClientError } from "@trpc/client";
import { createTRPCOptionsProxy } from "@trpc/tanstack-react-query";
import { renderToStaticMarkup } from "react-dom/server";
import SuperJSON from "superjson";
import { ToastProvider } from "../../lib/toast";
import { TRPCProvider } from "../../lib/trpc";
import { ProjectConfig } from "./ProjectConfig";

/** The form's first paint, with the settings read failing as `code` says. */
function painted(code: string, read: boolean): string {
	const client = createTRPCClient<AppRouter>({
		links: [
			httpBatchLink({
				transformer: SuperJSON,
				url: "http://localhost/api/trpc",
			}),
		],
	});
	// An error stays one on mount, as it reads once its retries are spent.
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retryOnMount: false } },
	});
	const trpc = createTRPCOptionsProxy({ client, queryClient });
	const queryKey = trpc.settings.get.queryKey({ project: "harbor" });
	queryClient
		.getQueryCache()
		.build(queryClient, { queryKey })
		.setState({
			status: "error",
			error: TRPCClientError.from({
				error: { message: "m", code: -32603, data: { code } },
			}) as never,
			data: (read ? { values: {} } : undefined) as never,
		});
	const router = createRouter({
		routeTree: createRootRoute(),
		history: createMemoryHistory({ initialEntries: ["/"] }),
	});
	return renderToStaticMarkup(
		<RouterContextProvider router={router}>
			<QueryClientProvider client={queryClient}>
				<TRPCProvider trpcClient={client} queryClient={queryClient}>
					<ToastProvider>
						<ProjectConfig project="harbor" />
					</ToastProvider>
				</TRPCProvider>
			</QueryClientProvider>
		</RouterContextProvider>,
	);
}

const UNREAD = "Could not read this project";

describe("the settings form while mfw is starting", () => {
	test("settings that were read stay a form", () => {
		expect(painted("SERVICE_UNAVAILABLE", true)).not.toContain(UNREAD);
	});

	test("settings never read say they could not be, and so does any other failure", () => {
		expect(painted("SERVICE_UNAVAILABLE", false)).toContain(UNREAD);
		expect(painted("INTERNAL_SERVER_ERROR", true)).toContain(UNREAD);
	});
});
