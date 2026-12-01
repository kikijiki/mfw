import { describe, expect, test } from "bun:test";
import type { AppRouter } from "@mfw/api";
import { PLAIN } from "@mfw/daemon/lead/plain-errors";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createTRPCClient } from "@trpc/client";
import { createTRPCOptionsProxy } from "@trpc/tanstack-react-query";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { TRPCProvider } from "../../lib/trpc";
import { StatusSummary } from "../files/FilesPage";
import { BranchesPage } from "./branches";
import { CommitsPage } from "./commits";
import { ComparePage } from "./compare";
import { WorktreePage, WorktreesPage } from "./worktrees";

type Trpc = ReturnType<typeof createTRPCOptionsProxy<AppRouter>>;

/** The page as it stands once its read has failed. */
function renderFailed(
	key: (trpc: Trpc) => readonly unknown[],
	page: ReactElement,
): string {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retryOnMount: false } },
	});
	const client = createTRPCClient<AppRouter>({ links: [] });
	const trpc = createTRPCOptionsProxy<AppRouter>({ client, queryClient });
	queryClient
		.getQueryCache()
		.build(queryClient, { queryKey: key(trpc) as unknown[] })
		.setState({
			status: "error",
			error: new Error(PLAIN.repoUnreadable),
			fetchStatus: "idle",
		});
	return renderToStaticMarkup(
		createElement(
			QueryClientProvider,
			{ client: queryClient },
			createElement(TRPCProvider, {
				trpcClient: client,
				queryClient,
				// biome-ignore lint/correctness/noChildrenProp: createElement(TRPCProvider, props) needs children inside props to typecheck
				children: page,
			}),
		),
	);
}

const SAID = "That does not mean there is nothing there.";

describe("a repository page whose read failed", () => {
	test("branches: says so, and counts nothing", () => {
		const html = renderFailed(
			(trpc) => trpc.repo.branches.queryKey({ project: "mfw" }),
			createElement(BranchesPage, {
				project: "mfw",
				q: undefined,
				kind: undefined,
			}),
		);
		expect(html).toContain("Could not list branches");
		expect(html).toContain(SAID);
		expect(html).not.toContain("0 of 0");
		expect(html).not.toContain("No branches match");
		expect(html).not.toContain("All 0");
	});

	test("worktrees: says so, and counts nothing", () => {
		const html = renderFailed(
			(trpc) => trpc.repo.worktrees.queryKey({ project: "mfw" }),
			createElement(WorktreesPage, { project: "mfw" }),
		);
		expect(html).toContain("Could not list worktrees");
		expect(html).toContain(SAID);
		expect(html).not.toContain("0 worktrees");
		expect(html).not.toContain("No worktrees");
	});

	test("one worktree: is not said to be gone", () => {
		const html = renderFailed(
			(trpc) => trpc.repo.worktrees.queryKey({ project: "mfw" }),
			createElement(WorktreePage, {
				project: "mfw",
				id: "root",
				f: undefined,
			}),
		);
		expect(html).toContain(SAID);
		expect(html).not.toContain("No such worktree");
	});

	// With no refs there is no ref to ask about, so the next read never starts.
	test("history: says so, never 'No commits'", () => {
		const html = renderFailed(
			(trpc) => trpc.repo.refs.queryKey({ project: "mfw" }),
			createElement(CommitsPage, {
				project: "mfw",
				refName: undefined,
				q: undefined,
				path: undefined,
			}),
		);
		expect(html).toContain("Could not read the history");
		expect(html).toContain(SAID);
		expect(html).not.toContain("No commits");
	});

	test("compare: says so, and does not ask the owner to choose", () => {
		const html = renderFailed(
			(trpc) => trpc.repo.refs.queryKey({ project: "mfw" }),
			createElement(ComparePage, {
				project: "mfw",
				a: null,
				b: null,
				mode: "three-dot",
				f: undefined,
			}),
		);
		expect(html).toContain("Could not list refs");
		expect(html).toContain(SAID);
	});

	test("the file browser: unknown changes are said, not left unmarked", () => {
		const counts = { conflicted: 0, unstaged: 0, staged: 0, untracked: 0 };
		const failed = renderToStaticMarkup(
			createElement(StatusSummary, {
				status: undefined,
				error: new Error(PLAIN.repoUnreadable),
				counts,
			}),
		);
		expect(failed).toContain("changes could not be read");
		expect(failed).not.toContain("clean");
		// A run's files are never compared with HEAD: nothing failed.
		const notCompared = renderToStaticMarkup(
			createElement(StatusSummary, {
				status: undefined,
				error: Object.assign(new Error("x"), { data: { code: "NOT_FOUND" } }),
				counts,
			}),
		);
		expect(notCompared).toBe("");
	});
});
