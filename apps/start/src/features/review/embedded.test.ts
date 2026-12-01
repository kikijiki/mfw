import { describe, expect, test } from "bun:test";
import type { AppRouter } from "@mfw/api";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createTRPCClient } from "@trpc/client";
import { createTRPCOptionsProxy } from "@trpc/tanstack-react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { ToastProvider } from "../../lib/toast";
import { TRPCProvider } from "../../lib/trpc";
import { NO_CHECKS } from "./DecisionBar";
import { ReviewPage } from "./ReviewPage";

const NOTHING = {
	change: { state: "none" },
	files: [],
	mergeJob: null,
	run: null,
};

/** A bundle with a run, its change as `over` says. */
const reviewed = (over: Record<string, unknown>) => ({
	taskId: "MFW-70",
	acceptanceCriteria: [],
	baseSha: "1".repeat(40),
	files: [],
	checks: [],
	acceptance: null,
	scope: null,
	review: null,
	reviewCause: null,
	run: {
		runId: "01RUN",
		attempt: 1,
		model: "sonnet",
		durationMs: 1000,
		usage: null,
	},
	// What an approval names besides the change: the checks at landing.
	checkPlan: {
		hash: "h",
		willRun: [{ kind: "run", value: "true" }],
		was: null,
		changed: false,
		unrecorded: false,
		since: "verified",
		project: "accepted",
		changes: [],
	},
	target: "main",
	mergeJob: null,
	pick: null,
	...over,
});

const SHOWN = "a".repeat(40);

/** A bundle's file, as `over` says. */
const file = (over: Record<string, unknown> = {}) => {
	const path = String(over.path ?? "src/a.ts");
	return {
		key: Buffer.from(path).toString("hex"),
		path,
		oldPath: path,
		status: "modified",
		oldText: "one\n",
		newText: "two\n",
		binary: false,
		unshown: null,
		paged: false,
		mode: null,
		added: 1,
		removed: 1,
		...over,
	};
};

/** The whole of the `<div …>` that carries `attribute`. */
const element = (html: string, attribute: string): string => {
	const at = html.indexOf(attribute);
	const start = html.lastIndexOf("<div", at);
	let depth = 0;
	for (const tag of html.slice(start).matchAll(/<(\/?)div\b/g)) {
		depth += tag[1] ? -1 : 1;
		if (depth === 0) return html.slice(start, start + tag.index);
	}
	return "";
};

/** The `<button …>` that carries `data-testid="approve"`. */
const approveButton = (html: string): string =>
	/<button[^>]*data-testid="approve"[^>]*>/.exec(html)?.[0] ?? "";
const isOff = (button: string): boolean => / disabled=""/.test(button);

/** ReviewPage with its data seeded, so it renders without a daemon. */
function render(embedded: boolean, bundle: unknown = NOTHING): string {
	const queryClient = new QueryClient();
	const client = createTRPCClient<AppRouter>({ links: [] });
	const trpc = createTRPCOptionsProxy<AppRouter>({ client, queryClient });
	queryClient.setQueryData(
		trpc.review.bundle.queryKey({ project: "mfw", taskId: "MFW-70" }),
		bundle as never,
	);
	queryClient.setQueryData(
		trpc.review.comments.list.queryKey({ project: "mfw", taskId: "MFW-70" }),
		[] as never,
	);
	queryClient.setQueryData(
		trpc.tasks.get.queryKey({ project: "mfw", id: "MFW-70" }),
		{ id: "MFW-70", title: "Parse config v2", status: "review" } as never,
	);
	queryClient.setQueryData(trpc.inbox.list.queryKey(), {
		items: [],
		counts: { total: 0, critical: 0, attention: 0 },
	} as never);
	return renderToStaticMarkup(
		createElement(
			ToastProvider,
			null,
			createElement(
				QueryClientProvider,
				{ client: queryClient },
				createElement(TRPCProvider, {
					trpcClient: client,
					queryClient,
					// biome-ignore lint/correctness/noChildrenProp: createElement(TRPCProvider, props) needs children inside props to typecheck
					children: createElement(ReviewPage, {
						project: "mfw",
						taskId: "MFW-70",
						embedded,
						onSelectFile: () => {},
					}),
				}),
			),
		),
	);
}

describe("what the review says about the change", () => {
	test("a change that was read can be approved, and names its commit", () => {
		const html = render(
			false,
			reviewed({
				change: { state: "read", commit: SHOWN, moved: false },
				files: [file()],
			}),
		);
		expect(html).not.toContain('data-testid="change-alert"');
		expect(html).toContain(`/p/mfw/repo/commit/${SHOWN}`);
		expect(approveButton(html)).not.toBe("");
		expect(isOff(approveButton(html))).toBe(false);
	});

	for (const [why, sentence] of [
		["no_base", "never recorded the commit it started from"],
		["not_imported", "never imported"],
		["unreadable", "did not give a complete answer"],
	]) {
		test(`unreadable (${why}) says so, never looks empty, and cannot be approved`, () => {
			const html = render(
				false,
				reviewed({ change: { state: "unreadable", why } }),
			);
			expect(html).toContain('role="alert"');
			expect(html).toContain("This change could not be read");
			expect(html).toContain(sentence as string);
			expect(html).toContain("This is not an empty change");
			for (const emptyish of [
				"This run changed nothing",
				"No files changed",
				"Nothing to review",
				"Files (0)",
			]) {
				expect(html).not.toContain(emptyish);
			}
			expect(isOff(approveButton(html))).toBe(true);
			expect(html).toContain("Approve is off: the change could not be read.");
			// Sending it back stays possible.
			const reject = /<button[^>]*data-testid="reject"[^>]*>/.exec(html)?.[0];
			expect(isOff(reject ?? "")).toBe(false);
		});
	}

	test("a run that really changed nothing says that, with no alert", () => {
		const html = render(
			false,
			reviewed({ change: { state: "read", commit: SHOWN, moved: false } }),
		);
		expect(html).toContain("This run changed nothing.");
		expect(html).not.toContain('role="alert"');
		expect(isOff(approveButton(html))).toBe(false);
	});

	test("work that moved after its checks is shown, and cannot be approved", () => {
		const html = render(
			false,
			reviewed({ change: { state: "read", commit: SHOWN, moved: true } }),
		);
		expect(html).toContain("This work moved after it was checked");
		expect(isOff(approveButton(html))).toBe(true);
	});

	const read = (files: unknown[]) =>
		reviewed({ change: { state: "read", commit: SHOWN, moved: false }, files });

	test("the picked attempt says it is the pick, and is approved like any other", () => {
		const html = render(
			false,
			reviewed({
				change: { state: "read", commit: SHOWN, moved: false },
				files: [file()],
				pick: { runId: "01RUN" },
			}),
		);
		expect(html).toContain('data-testid="pick-note"');
		expect(html).toContain("mfw takes in this one or nothing");
		expect(isOff(approveButton(html))).toBe(false);
	});

	test("another attempt than the picked one cannot be approved, and says why", () => {
		const html = render(
			false,
			reviewed({
				change: { state: "read", commit: SHOWN, moved: false },
				files: [file()],
				pick: { runId: "01OTHER" },
			}),
		);
		expect(html).not.toContain('data-testid="pick-note"');
		expect(isOff(approveButton(html))).toBe(true);
		expect(html).toContain("Another attempt was picked for this task");
		const reject = /<button[^>]*data-testid="reject"[^>]*>/.exec(html)?.[0];
		expect(isOff(reject ?? "")).toBe(false);
	});

	test("while landing keeps failing, git's words are quoted with every hidden character written out, and the way out said", () => {
		const hidden = String.fromCodePoint(0x202e);
		const html = render(
			false,
			reviewed({
				change: { state: "read", commit: SHOWN, moved: false },
				files: [file()],
				mergeJob: {
					state: "queued",
					paused: null,
					cancelCause: null,
					target: "main",
					waits: null,
					blocked: {
						by: "git",
						said: `error: would be overwritten:\n\tpay${hidden}load.sh <img>`,
						failures: 3,
					},
				},
			}),
		);
		expect(html).toContain("Landing this keeps failing");
		const quoted = /<blockquote[^>]*>([\s\S]*?)<\/blockquote>/.exec(html)?.[1];
		expect(quoted).toContain("would be overwritten");
		expect(quoted).toContain("⟨U+202E⟩");
		expect(quoted).toContain("&lt;img&gt;");
		expect(html).not.toContain(hidden);
		expect(html).toContain("delete a leftover lock file");
		expect(html).not.toContain("behind the merge lock");
	});

	// An approval names the checks that would run: none read, none to name.
	test("a change whose checks cannot be read cannot be approved", () => {
		const html = render(
			false,
			reviewed({
				change: { state: "read", commit: SHOWN, moved: false },
				files: [file()],
				checkPlan: null,
			}),
		);
		expect(isOff(approveButton(html))).toBe(true);
		expect(html).toContain(NO_CHECKS);
		const reject = /<button[^>]*data-testid="reject"[^>]*>/.exec(html)?.[0];
		expect(isOff(reject ?? "")).toBe(false);
	});

	test("a file that cannot be shown is said, with its facts, and holds Approve", () => {
		const html = render(
			false,
			read([
				file({
					path: "tool.bin",
					status: "added",
					newText: "",
					oldText: "",
					binary: true,
					unshown: {
						why: "binary",
						old: null,
						new: { mode: "100755", bytes: 4096, hash: "f".repeat(40) },
					},
				}),
			]),
		);
		expect(html).toContain('data-testid="unshown-file"');
		expect(html).toContain("mfw cannot show this file’s contents");
		for (const fact of [
			"“tool.bin”",
			"mode 100755, 4096 bytes",
			"f".repeat(40),
			"no file",
			`git cat-file -p ${"f".repeat(40)}`,
		]) {
			expect(html).toContain(fact);
		}
		// The acknowledgement names it, unticked, and nothing else will do.
		expect(html).toContain('data-testid="acknowledge-unshown"');
		expect(html).toContain("I have not been shown what is in the file");
		expect(html).not.toContain('checked=""');
		expect(isOff(approveButton(html))).toBe(true);
		expect(html).toContain(
			"Approve is off until you acknowledge the files that cannot be shown.",
		);
		// The agent's account is never offered as a stand-in for the file.
		const card = html.slice(
			html.indexOf('data-testid="unshown-file"'),
			html.indexOf("Acceptance"),
		);
		const from = html.indexOf('data-testid="acknowledge-unshown"');
		const asked = html.slice(from, html.indexOf("</fieldset>", from));
		for (const part of [card, asked]) {
			expect(part.length).toBeGreaterThan(100);
			expect(part).not.toMatch(/report|checks|agent/i);
		}
	});

	// A bar that stays on screen takes its height from the change: on a phone,
	// a list in it left nothing of the change to read.
	test("what is owed is asked in the page, and the fixed bar only points at it", () => {
		const html = render(
			false,
			read([
				file({
					path: "tool.bin",
					binary: true,
					unshown: {
						why: "binary",
						old: null,
						new: { mode: "100755", bytes: 4096, hash: "f".repeat(40) },
					},
				}),
			]),
		);
		const bar = html.indexOf('class="sticky bottom-0');
		expect(bar).toBeGreaterThan(0);
		const asked = html.indexOf('data-testid="acknowledge-unshown"');
		expect(asked).toBeGreaterThan(0);
		expect(asked).toBeLessThan(bar);
		expect(html.slice(bar)).toContain(">Show the files</button>");
		// Nothing owed, nothing to point at.
		expect(render(false, read([file()]))).not.toContain("Show the files");
	});

	test("on a narrow screen the review's own heading scrolls with the change, and the bar stands outside what scrolls", () => {
		// A server render is the narrow layout: one scroller around the heading
		// and the change.
		const html = render(true, read([file()]));
		const scroller = element(html, 'data-testid="review-scroll"');
		expect(scroller.slice(0, scroller.indexOf(">"))).toContain("overflow-auto");
		expect(scroller).toContain("Parse config v2");
		expect(scroller).toContain('data-testid="review-columns"');
		expect(html).not.toContain("min-h-0 flex-1 flex-col gap-3 overflow-auto");
		// Over nothing that scrolls: a bar there would hide what is under it.
		expect(scroller).not.toContain('data-testid="approve"');
		expect(html).toContain('data-testid="approve"');
	});

	test("two names shown alike by nothing but their bytes are two entries", () => {
		const html = render(
			false,
			read([
				file({ key: "72ff", path: "run⟨0xFF⟩.sh" }),
				file({ key: "72fe", path: "run⟨0xFE⟩.sh" }),
			]),
		);
		// The narrow layout's list: each choice carries its own key.
		expect(html).toMatch(/<option value="72ff"[^>]*>“run⟨0xFF⟩\.sh”/);
		expect(html).toMatch(/<option value="72fe"[^>]*>“run⟨0xFE⟩\.sh”/);
	});
});

describe("ReviewPage mounted as a tab", () => {
	test("embedded, it carries no page chrome of its own", () => {
		const html = render(true);
		expect(html).toContain("Parse config v2");
		expect(html).not.toContain("/p/mfw/board");
		expect(html).not.toContain("/p/mfw/tasks/MFW-70");
	});

	test("as a page it keeps its way back to the board and the task", () => {
		const html = render(false);
		expect(html).toContain("/p/mfw/board");
		expect(html).toContain("/p/mfw/tasks/MFW-70");
	});
});
