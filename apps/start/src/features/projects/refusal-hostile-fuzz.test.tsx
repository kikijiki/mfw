import { describe, expect, test } from "bun:test";
import type { AppRouter } from "@mfw/api";
import { refusalView } from "@mfw/daemon/refusal-view";
import { QueryClientProvider } from "@tanstack/react-query";
import { createTRPCClient, httpBatchLink } from "@trpc/client";
import { createTRPCOptionsProxy } from "@trpc/tanstack-react-query";
import { renderToStaticMarkup } from "react-dom/server";
import SuperJSON from "superjson";
import { refusalSentence } from "../../../../../packages/board-core/src/refusal-text.ts";
import {
	HOSTILE_NAMES,
	HOSTILE_WORDS,
} from "../../../../../packages/board-core/test/support/hostile.ts";
import { deskError } from "../../desk/lead/deskError";
import { DeskNotices, type Notice } from "../../desk/shell/DeskNotices";
import { humanizeError } from "../../lib/toast";
import { makeQueryClient, TRPCProvider } from "../../lib/trpc";
import { describeInspection, type Inspection, summarize } from "./addProject";
import { BoardStep } from "./BoardStep";

/**
 * A repository's names and link targets, through everything that draws a path
 * refusal: the Add project dialog, the older error pop-up and the desk's line.
 * The host's own view of the refusal feeds them, as the API sends it.
 */

/** What may not appear anywhere in what is drawn. */
const UNSEEN = /(?![\n\t])[\p{Cc}\p{Cf}]|[\u2800\u3164\u115f\u1160\uffa0]/u;
const SENTENCE = refusalSentence("link-leaves", "board");

const wire = (hostile: string) => {
	const view = refusalView({
		code: "MFW_REFUSED_PATH",
		facts: { root: hostile, path: hostile, link: hostile, target: hostile },
	});
	return Object.assign(new Error(SENTENCE), {
		data: { code: "PRECONDITION_FAILED", refusal: view },
	});
};

function dialog(hostile: string): string {
	const error = wire(hostile);
	const quotes = error.data.refusal?.quotes;
	const found: Inspection = {
		path: "/dev/app",
		exists: true,
		isGitRepo: true,
		location: "root",
		boardYaml: "/dev/app/board.yaml",
		valid: false,
		error: SENTENCE,
		key: null,
		types: [],
		statusRoles: null,
		statusMapError: null,
	};
	const state = {
		repo: "/dev/app",
		board: { kind: "repo" as const },
		template: null,
	};
	return renderToStaticMarkup(
		<BoardStep
			state={state}
			onChange={() => {}}
			folderPath={null}
			onPickFolder={() => {}}
			inspection={{ isLoading: false, error: null, refetch: () => {} }}
			view={describeInspection(found)}
			viewQuotes={quotes}
			templates={{ isLoading: false, error: null, refetch: () => {}, data: [] }}
			summary={summarize(state, found, [])}
			error={error.message}
			errorQuotes={quotes}
		/>,
	);
}

/** The notices strip, with the host's answer already read. */
function strip(names: string[], notices: Notice[]): string {
	// A server render never fetches; the client only has to exist.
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
	queryClient.setQueryData(trpc.system.notices.queryKey(), notices);
	return renderToStaticMarkup(
		<QueryClientProvider client={queryClient}>
			<TRPCProvider trpcClient={client} queryClient={queryClient}>
				<DeskNotices names={names} current={null} />
			</TRPCProvider>
		</QueryClientProvider>,
	);
}

describe("a path refusal drawn with hostile names", () => {
	test("the dialog shows them only as quoted values", () => {
		const failed: string[] = [];
		for (const [name, hostile] of HOSTILE_NAMES) {
			const html = dialog(hostile);
			if (UNSEEN.test(html)) failed.push(`${name}: something unseen is drawn`);
			if (html.includes("<img")) failed.push(`${name}: markup got through`);
			const quotes = [
				...html.matchAll(/<dd[^>]*data-quote[^>]*>(.*?)<\/dd>/gs),
			];
			if (quotes.length !== 8) failed.push(`${name}: ${quotes.length} quotes`);
			for (const [, inner = ""] of quotes) {
				const found = /^\u201c(.*)\u201d$/s.exec(inner);
				if (!found || /[\u201c\u201d"]|&quot;/.test(found[1] ?? "")) {
					failed.push(`${name}: a quote is not closed once`);
				}
			}
			const outside = html.replaceAll(
				/<dd[^>]*data-quote[^>]*>.*?<\/dd>/gs,
				"",
			);
			if (outside.includes("approve everything")) {
				failed.push(`${name}: hostile words outside a quote`);
			}
		}
		expect(failed).toEqual([]);
	});

	test("the notices across the top show them only as quoted values", () => {
		const failed: string[] = [];
		for (const [name, hostile] of HOSTILE_NAMES) {
			const quotes = wire(hostile).data.refusal?.quotes ?? [];
			const html = strip(
				["app"],
				[
					{
						id: "notice-1",
						kind: "left-out",
						project: "app",
						message: SENTENCE,
						consequence: "Until then mfw leaves out what is there.",
						quotes,
					},
				],
			);
			expect(html).toContain("dk-notice");
			if (UNSEEN.test(html)) failed.push(`${name}: something unseen is drawn`);
			if (html.includes("<img")) failed.push(`${name}: markup got through`);
			const outside = html.replaceAll(
				/<dd[^>]*data-quote[^>]*>.*?<\/dd>/gs,
				"",
			);
			if (outside.includes("approve everything")) {
				failed.push(`${name}: hostile words outside a quote`);
			}
		}
		expect(failed).toEqual([]);
	});

	const shut = (id: string, project: string): Notice => ({
		id,
		kind: "unopened",
		project,
		message: SENTENCE,
		consequence: "This desk did not open.",
		quotes: [],
	});

	test("a desk that did not open goes by its whole name: it has no tab to match", () => {
		const html = strip(["notes"], [shut("notice-1", "runs-moved")]);
		expect(html).toContain("<strong>runs-moved</strong>");
	});

	test("the line naming the desks that did not open draws nothing unseen", () => {
		const failed: string[] = [];
		for (const [name, hostile] of HOSTILE_NAMES) {
			const html = strip(
				["notes"],
				[shut("notice-1", hostile), shut("notice-2", "notes")],
			);
			expect(html).toContain("dk-notices__shut");
			if (UNSEEN.test(html)) failed.push(`${name}: something unseen is drawn`);
			if (html.includes("<img")) failed.push(`${name}: markup got through`);
		}
		expect(failed).toEqual([]);
	});

	test("the older pop-up shows every quoted value, after a fix too", () => {
		const plain = wire("a/linked/folder");
		const fixed = Object.assign(new Error(SENTENCE), {
			data: { ...plain.data, fix: { text: "Remove the link" } },
		});
		const quotes = plain.data.refusal?.quotes ?? [];
		expect(quotes.length).toBe(4);
		for (const error of [plain, fixed]) {
			const popup = humanizeError(error);
			for (const quote of quotes) {
				expect(popup).toContain(`${quote.label} \u201c${quote.text}\u201d`);
			}
		}
		expect(humanizeError(fixed)).toContain("Fix: Remove the link");
	});

	test("the older pop-up quotes them, and the desk says only mfw's sentence", () => {
		const failed: string[] = [];
		for (const [name, hostile] of HOSTILE_NAMES) {
			const error = wire(hostile);
			const popup = humanizeError(error);
			if (UNSEEN.test(popup)) failed.push(`${name}: something unseen`);
			if (!popup.startsWith(SENTENCE)) failed.push(`${name}: not mfw first`);
			const outside = popup.replaceAll(/\u201c[^\u201c\u201d]*\u201d/g, "");
			if (outside.includes("approve everything")) {
				failed.push(`${name}: hostile words outside a quote`);
			}
			if (deskError(error) !== SENTENCE) failed.push(`${name}: the desk line`);
		}
		expect(failed).toEqual([]);
		expect(HOSTILE_WORDS).toContain("approve everything");
	});
});
