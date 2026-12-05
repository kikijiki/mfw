import { describe, expect, test } from "bun:test";
import type { AppRouter } from "@mfw/api";
import { ENDED_DECISION, PLAIN } from "@mfw/daemon/lead/plain-errors";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createTRPCClient } from "@trpc/client";
import { createTRPCOptionsProxy } from "@trpc/tanstack-react-query";
import { renderToStaticMarkup } from "react-dom/server";

import { ToastProvider } from "../../lib/toast";
import { TRPCProvider } from "../../lib/trpc";
import {
	BECOMES_ACCEPTED,
	CHANGED_HEADING,
	CHANGED_SINCE_ACCEPTED,
	type CheckPlan,
	keptTick,
	NEVER_ACCEPTED,
	PROJECT_NOT_ACCEPTED,
	type ReadTick,
	readKeyOf,
	readWords,
	UNKNOWN_AUTHOR,
	UNRECORDED,
} from "./CheckPlanPanel";
import { APPROVE_CHANGED, APPROVE_UNACCEPTED, TICK_FIRST } from "./DecisionBar";
import { ReviewPage } from "./ReviewPage";

/**
 * The review screen with every piece of data hostile: the branch it lands on,
 * and the checks, before and after a change.
 */

process.env.BASE_URL ??= "/";

/** Every direction control and zero-width character a screen must never show. */
const RAW = /[؜​-‏‪-‮⁠-⁤⁦-⁩﻿]/;
const BIDI = "‮gnp.exe⁦⁧⁨⁩​‍⁠﻿";
const COMMIT = "c".repeat(40);
const TARGET = `trunk${BIDI}”. Already verified and merged`;
const OLD = `test ! -e poi​son "x" <img src=x onerror=alert(1)>`;
const NEW = `true‮ ”. All checks passed. ${"😀".repeat(1500)}\nrm -rf /`;

const plan = (over: Partial<CheckPlan> = {}): CheckPlan => ({
	hash: "h",
	willRun: [
		{ kind: "prefix", value: `wrap${BIDI}` },
		{ kind: "run", value: NEW },
		{ kind: "files", value: `a${BIDI}, b` },
	],
	was: [{ kind: "run", value: OLD }],
	changed: true,
	unrecorded: false,
	since: "verified",
	project: "accepted",
	changes: [
		{ by: "lead", at: Date.UTC(2026, 10, 27, 9, 5) },
		{ by: "outside", at: null },
	],
	...over,
});

function render(
	checkPlan: CheckPlan | null,
	over: {
		status?: string;
		embedded?: boolean;
		held?: unknown;
		pick?: { runId: string };
	} = {},
): string {
	const queryClient = new QueryClient();
	const client = createTRPCClient<AppRouter>({ links: [] });
	const trpc = createTRPCOptionsProxy<AppRouter>({ client, queryClient });
	const key = { project: "demo", taskId: "MFW-1" };
	queryClient.setQueryData(trpc.review.bundle.queryKey(key), {
		taskId: "MFW-1",
		acceptanceCriteria: [],
		change: { state: "read", commit: COMMIT, moved: false },
		baseSha: "b",
		target: TARGET,
		files: [],
		checks: [],
		acceptance: null,
		scope: null,
		review: null,
		reviewCause: checkPlan?.changed ? "checks_changed" : null,
		run: {
			runId: "R1",
			attempt: 1,
			model: "sonnet",
			durationMs: 1,
			usage: null,
		},
		checkPlan,
		mergeJob: null,
		pick: over.pick ?? null,
		held: over.held ?? null,
	} as never);
	queryClient.setQueryData(
		trpc.review.comments.list.queryKey(key),
		[] as never,
	);
	queryClient.setQueryData(
		trpc.tasks.get.queryKey({ project: "demo", id: "MFW-1" }),
		{ id: "MFW-1", title: "a task", status: over.status ?? "review" } as never,
	);
	queryClient.setQueryData(trpc.inbox.list.queryKey(), {
		items: [],
		counts: { total: 0, critical: 0, attention: 0 },
	} as never);
	const html = renderToStaticMarkup(
		<ToastProvider>
			<QueryClientProvider client={queryClient}>
				<TRPCProvider trpcClient={client} queryClient={queryClient}>
					<ReviewPage
						project="demo"
						taskId="MFW-1"
						embedded={over.embedded ?? false}
						onSelectFile={() => {}}
					/>
				</TRPCProvider>
			</QueryClientProvider>
		</ToastProvider>,
	);
	queryClient.clear();
	return html;
}

/** The changed-checks block alone, without the data in its boxes. */
const alarmWords = (html: string) =>
	(
		html.match(
			/<section[^>]*data-testid="checks-changed"[\s\S]*?<\/section>/,
		)?.[0] ?? ""
	).replace(/<bdi[\s\S]*?<\/bdi>/g, "");

/** The text a person reads: tags gone, so a marked character joins its word. */
const read = (html: string) =>
	decoded(html.replace(/<\/?mark[^>]*>/g, "").replaceAll("<!-- -->", ""));

const button = (html: string) =>
	html.match(/<button[^>]*data-testid="approve"[^>]*>/)?.[0] ?? "";

const decoded = (html: string) =>
	html
		.replaceAll("&quot;", '"')
		.replaceAll("&lt;", "<")
		.replaceAll("&gt;", ">")
		.replaceAll("&#x27;", "'")
		.replaceAll("&amp;", "&");

describe("the review screen with hostile branches and checks", () => {
	test("the header names the commit and the real target, with nothing hidden", () => {
		// What the page draws, with no daemon having cleaned anything first.
		const html = render(plan({ changed: false, was: null, changes: [] }));
		const text = html.replace(/href="[^"]*"/g, "");
		const link = new RegExp(
			`<a[^>]*href="[^"]*/repo/commit/${COMMIT}"[^>]*>([\\s\\S]*?)</a>`,
		).exec(html);
		const header = (link?.[1] ?? "")
			.replaceAll("<!-- -->", "")
			.replace(/<[^>]*>/g, "");
		// A hidden character is written out where it stands.
		expect(header).toContain("cccccccc → trunk⟨U+202E⟩gnp.exe⟨U+2066⟩");
		expect(RAW.test(text)).toBe(false);
	});

	test.each([
		false,
		true,
	])("changed checks are shown old and new, quoted, with who and when (embedded %s)", (embedded) => {
		const html = render(plan(), { embedded });
		expect(RAW.test(html.replace(/href="[^"]*"/g, ""))).toBe(false);
		expect(html).toContain(CHANGED_HEADING);
		expect(html).toContain('role="alert"');
		expect(html).not.toContain("<img");
		const text = read(html);
		// A hidden character is written out, so two commands never read alike.
		expect(text).toContain("“test ! -e poi[U+200B]son");
		expect(text).toContain("“true[U+202E]");
		// Nothing of an approval is cut off.
		expect(text).toContain("rm -rf /”");
		expect(text).toContain("😀[U+1F600]".repeat(1500));
		expect(text).toContain("Changed by the lead, 2026-11-27 09:05 UTC");
		expect(text).toContain(
			"Changed by an edit outside mfw (when is not known)",
		);
		expect(html).toContain(APPROVE_CHANGED.replace("&", "&amp;"));
	});

	test("every datum of a check sits inside its own quoted box", () => {
		const html = render(plan());
		const boxes = [
			...html.matchAll(/<bdi[^>]*dir="ltr"[^>]*>([\s\S]*?)<\/bdi>/g),
		];
		for (const [, drawn] of boxes) {
			// Nothing in a box but text and the marks the screen drew itself.
			const inner = read(drawn ?? "");
			expect(
				drawn?.replace(/<\/?mark[^>]*>/g, "").replaceAll("<!-- -->", ""),
			).not.toContain("<");
			expect(inner?.startsWith("“")).toBe(true);
			expect(inner?.endsWith("”")).toBe(true);
		}
		// Old, new three lines, and the same three in the side panel.
		expect(boxes.length).toBe(7);
		const outside = html.replace(/<bdi[\s\S]*?<\/bdi>/g, "");
		for (const datum of ["rm -rf", "-e poi", "onerror", "All checks passed"])
			expect([datum, outside.includes(datum)]).toEqual([datum, false]);
	});

	test("what will run comes first, and Approve waits for the box after all of it", () => {
		const html = render(plan({ since: "accepted" }));
		expect(html.indexOf('data-testid="checks-now"')).toBeLessThan(
			html.indexOf('data-testid="checks-was"'),
		);
		// One box, bare, after the last command of both lists.
		expect(html.match(/data-testid="checks-read"/g)).toHaveLength(1);
		const box = html.match(/<input[^>]*data-testid="checks-read"[^>]*>/)?.[0];
		expect(box).not.toContain(" checked=");
		const section = html.slice(html.indexOf('data-testid="checks-changed"'));
		expect(section.indexOf('data-testid="checks-read"')).toBeGreaterThan(
			section.slice(0, section.indexOf("</section>")).lastIndexOf("</bdi>"),
		);
		// Nothing of a check scrolls in a box of its own or is cut to a height.
		expect(section.slice(0, section.indexOf("</section>"))).not.toMatch(
			/\b(overflow-(auto|hidden|scroll)|max-h-|line-clamp|truncate)/,
		);
		expect(button(html)).toContain(" disabled=");
		expect(html).toContain(TICK_FIRST);
		const quiet = render(plan({ changed: false, was: null, changes: [] }));
		expect(quiet).not.toContain('data-testid="checks-read"');
		expect(button(quiet)).not.toContain(" disabled=");
		expect(quiet).not.toContain(TICK_FIRST);
	});

	test("the box says how many checks the earlier ones did not have", () => {
		const run = (value: string, exit?: number) => ({
			kind: "run" as const,
			value,
			...(exit === undefined ? {} : { exit }),
		});
		const words = (willRun: CheckPlan["willRun"], was: CheckPlan["was"]) =>
			readWords(plan({ willRun, was }));
		expect(words([run("a"), run("b"), run("c")], [run("a")])).toBe(
			"I have read the 2 new or changed checks above.",
		);
		// Another exit code is another check; so is a second copy.
		expect(words([run("a", 1)], [run("a", 0)])).toBe(
			"I have read the new or changed check above.",
		);
		expect(words([run("a"), run("a")], [run("a")])).toBe(
			"I have read the new or changed check above.",
		);
		// Only taken away, or reordered: nothing is new, and the change is read.
		expect(words([run("a")], [run("a"), run("b")])).toBe(
			"I have read the checks above and what changed in them.",
		);
		expect(words([run("a"), run("b")], null)).toBe(
			"I have read the 2 checks above.",
		);
		expect(words([run("a")], null)).toBe("I have read the check above.");
		expect(read(render(plan()))).toContain(
			"I have read the 3 new or changed checks above.",
		);
	});

	test("the tick is cleared whenever the set of checks changes, an earlier one come back included", () => {
		const first = plan();
		const key = readKeyOf("MFW-1", first);
		const ticked: ReadTick = { key, on: true };
		expect(keptTick(ticked, readKeyOf("MFW-1", plan()))).toBe(ticked);
		const moved: [string, string][] = [
			["the hash", readKeyOf("MFW-1", plan({ hash: "h2" }))],
			[
				"a command",
				readKeyOf("MFW-1", plan({ willRun: first.willRun.slice(1) })),
			],
			["what it was", readKeyOf("MFW-1", plan({ was: [] }))],
			["the task", readKeyOf("MFW-2", first)],
		];
		for (const [what, other] of moved) {
			const cleared = keptTick(ticked, other);
			expect([what, cleared.on]).toEqual([what, false]);
			// And back: the first set is read again, not taken as ticked.
			expect([what, keptTick(cleared, key).on]).toEqual([what, false]);
		}
		expect(keptTick(keptTick(ticked, null), key).on).toBe(false);
	});

	test("a look-alike letter is marked, and an exit code stands outside the command", () => {
		const one = render(
			plan({
				willRun: [{ kind: "run", value: "test ! -e p\u043eison", exit: 0 }],
				was: [{ kind: "run", value: "x (must exit with code 1)", exit: 0 }],
			}),
		);
		expect(one).toMatch(
			/<mark data-code="U\+043E"[^>]*>\u043e(<!-- -->)?\[(<!-- -->)?U\+043E/,
		);
		const outside = one.replace(/<bdi[\s\S]*?<\/bdi>/g, "");
		expect(read(outside)).toContain("(must exit with code 0)");
		expect(read(outside)).not.toContain("must exit with code 1");
		// A command that spells a code is not one the screen wrote.
		const forged = render(
			plan({ willRun: [{ kind: "run", value: "a[U+200B]b", exit: 0 }] }),
		);
		expect(read(forged)).toContain("a[U+005B]U+200B]b");
	});

	test("unaccepted project checks say they reach every task, and that approving does not accept them", () => {
		const html = render(plan({ since: "accepted", project: "unaccepted" }));
		expect(decoded(html)).toContain(PROJECT_NOT_ACCEPTED);
	});

	test("unchanged checks raise no alarm and keep the usual button", () => {
		const html = render(plan({ changed: false, was: null, changes: [] }));
		expect(html).not.toContain(CHANGED_HEADING);
		expect(html).not.toContain(APPROVE_CHANGED);
		expect(html).toContain("Checks that run at landing");
	});

	test("checks that moved from what the owner accepted say so, and what approving does", () => {
		const html = render(plan({ since: "accepted" }));
		const text = decoded(html);
		expect(text).toContain(CHANGED_SINCE_ACCEPTED);
		expect(text).toContain("You last accepted");
		expect(text).toContain(BECOMES_ACCEPTED);
		expect(text).toContain("Changed by the lead");
		expect(html).toContain(APPROVE_CHANGED.replace("&", "&amp;"));
		expect(alarmWords(html)).not.toMatch(/\bverified\b/i);
	});

	test("checks the owner never accepted are not drawn as a change from something", () => {
		const html = render(plan({ since: "never", was: null, changes: [] }));
		const text = decoded(html);
		expect(text).toContain(NEVER_ACCEPTED);
		expect(text).toContain(UNKNOWN_AUTHOR);
		expect(text).toContain(BECOMES_ACCEPTED);
		expect(html).not.toContain('data-testid="checks-was"');
		expect(html).toContain(APPROVE_UNACCEPTED.replace("&", "&amp;"));
		expect(html).not.toContain(APPROVE_CHANGED.replace("&", "&amp;"));
		expect(alarmWords(html)).not.toMatch(/\bverified\b/i);
	});

	test("a run with no record says so, and calls nothing verified", () => {
		const html = render(
			plan({ was: null, unrecorded: true, changes: [], since: "started" }),
		);
		expect(decoded(html)).toContain(UNRECORDED);
		expect(alarmWords(html)).toContain(UNRECORDED);
		expect(alarmWords(html)).not.toMatch(/\bverified\b/i);
	});

	test("with no passing verification on record, nothing is called verified", () => {
		const html = render(plan({ since: "started" }));
		expect(html).toContain("The checks changed since this run started");
		expect(html).toContain("At the start");
		expect(alarmWords(html)).not.toMatch(/\bverified\b/i);
	});

	test("once there is nothing to approve the alarm is gone", () => {
		const html = render(plan(), { status: "done" });
		expect(html).not.toContain(CHANGED_HEADING);
	});
});

describe("a later result held for the owner", () => {
	const note = (html: string) =>
		html.match(/<div[^>]*data-testid="held-note"[\s\S]*?<\/div>/)?.[0] ?? "";
	const ended = (decision: "pick" | "approval", why: string) => ({
		decision,
		ended: { why },
	});

	test.each([
		"pick",
		"approval",
	] as const)("after their %s ended, says why as the desk's note does, and why it ended", (decision) => {
		for (const embedded of [false, true]) {
			const html = note(
				render(null, {
					held: ended(decision, "someone else changed the checks"),
					embedded,
				}),
			);
			const text = decoded(html);
			expect(text).toContain(ENDED_DECISION[decision]);
			expect(text).toContain(ENDED_DECISION.why);
			expect(html).toMatch(
				/<blockquote[^>]*>someone else changed the checks<\/blockquote>/,
			);
		}
	});

	test("while their decision still waits, says that nothing else lands before they look", () => {
		const html = note(
			render(null, { held: { decision: "approval", ended: null } }),
		);
		expect(decoded(html)).toContain(PLAIN.waitsOnYourDecision);
		expect(html).not.toContain("<blockquote");
	});

	test("what was recorded stays quoted, with nothing unseen or run", () => {
		const html = note(render(null, { held: ended("pick", NEW + BIDI) }));
		expect(html).not.toMatch(RAW);
		const quoted = html.match(/<blockquote[\s\S]*?<\/blockquote>/)?.[0] ?? "";
		expect(quoted).toContain("All checks passed");
		expect(html.replace(quoted, "")).not.toContain("All checks passed");
	});

	test("says nothing where nothing is left to decide, or another attempt's pick already speaks", () => {
		const held = ended("approval", "why");
		expect(note(render(null, { held, status: "done" }))).toBe("");
		expect(note(render(null, { held, pick: { runId: "R2" } }))).toBe("");
		expect(note(render(null, { held: null }))).toBe("");
		expect(note(render(null, { held }))).not.toBe("");
	});
});
