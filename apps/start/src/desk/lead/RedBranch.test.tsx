import { describe, expect, test } from "bun:test";
import type { AppRouter } from "@mfw/api";
import type { InboxItem } from "@mfw/daemon/inbox";
import { describeCard } from "@mfw/daemon/lead/cards";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterContextProvider,
} from "@tanstack/react-router";
import { createTRPCClient } from "@trpc/client";
import { createTRPCOptionsProxy } from "@trpc/tanstack-react-query";
import { renderToStaticMarkup } from "react-dom/server";

import { ProjectSettingsPage } from "../../features/settings/ProjectSettingsPage";
import { ToastProvider } from "../../lib/toast";
import { TRPCProvider } from "../../lib/trpc";
import { screenOfNote } from "./noteActions";
import { STOP_LABEL } from "./StopRequiring";

/**
 * The red note's "Look at it" with no task to blame opens the desk's settings,
 * and the Stop is there.
 */

const bare = {
	id: "main_red:harbor",
	project: "harbor",
	kind: "main_red" as const,
	severity: "critical" as const,
	attention: "act" as const,
	title: "“main” is red",
	detail: "not traced to one task",
	onBranch: "main",
	ref: "brain",
	ts: 1,
	holds: true as const,
	redFor: [
		{
			key: "a".repeat(32),
			lines: [{ kind: "run" as const, value: "bun test", exit: 0 }],
			earlier: null,
		},
	],
};
const note: InboxItem = { ...bare, card: describeCard(bare) };

function settingsOf(project: string, items: InboxItem[]) {
	const queryClient = new QueryClient();
	const client = createTRPCClient<AppRouter>({ links: [] });
	const trpc = createTRPCOptionsProxy<AppRouter>({ client, queryClient });
	queryClient.setQueryData(trpc.inbox.list.queryKey(), { items } as never);
	const router = createRouter({
		routeTree: createRootRoute(),
		history: createMemoryHistory({ initialEntries: ["/"] }),
	});
	return renderToStaticMarkup(
		<RouterContextProvider router={router}>
			<ToastProvider>
				<QueryClientProvider client={queryClient}>
					<TRPCProvider trpcClient={client} queryClient={queryClient}>
						<ProjectSettingsPage project={project} />
					</TRPCProvider>
				</QueryClientProvider>
			</ToastProvider>
		</RouterContextProvider>,
	);
}

describe("the red branch on the desk's settings", () => {
	test("is where its note's “Look at it” goes with no task to blame, and has its Stop", () => {
		expect(screenOfNote(note)).toEqual({ kind: "desk-settings" });
		const html = settingsOf("harbor", [note]);
		expect(html).toContain(STOP_LABEL);
		expect(html).toContain(note.card?.title as string);
		expect(html).toContain("bun test");
		// On the old view's paper inside the dark screen, the desk's controls
		// take the paper's colours: the screen's would be faint on it.
		expect(html).toContain('class="dk-redbranch dk-paper"');
	});

	test("is only on its own desk, and only while it is red", () => {
		expect(settingsOf("orders", [note])).not.toContain(STOP_LABEL);
		expect(settingsOf("harbor", [])).not.toContain(STOP_LABEL);
	});
});
