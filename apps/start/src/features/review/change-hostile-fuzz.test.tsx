import { describe, expect, test } from "bun:test";
import type { AppRouter } from "@mfw/api";
import { INVISIBLE } from "@mfw/daemon/lead/invisible";
import { rawParts, showRaw } from "@mfw/daemon/lead/quote-data";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createTRPCClient } from "@trpc/client";
import { createTRPCOptionsProxy } from "@trpc/tanstack-react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { ToastProvider } from "../../lib/toast";
import { TRPCProvider } from "../../lib/trpc";
import { FileDiffView } from "../files/FileDiffView";
import { GroupCompareView } from "../inspector/GroupCompare";
import type { GroupData } from "../inspector/groupGate";
import { ChangedFiles } from "../repo/parts";
import { CloseUnmergedBody, closeUnmergedWords } from "../tasks/CloseUnmerged";
import {
	AcknowledgeUnshown,
	FileTitle,
	PagedDiffView,
	UnshownFile,
} from "./ChangeFiles";
import { UnreadableChange } from "./ChangeState";
import { DiffView } from "./DiffView";
import { FileList, ReviewPage } from "./ReviewPage";

/**
 * Hostile text through everything that draws a change: file names, the diff's
 * header and lines, comments, checks, the agent's report, reviewer findings.
 * Nothing hidden or reordering may reach the screen, and in a change nothing
 * may be dropped quietly either: it is written out where it stands.
 */

// AppLink prefixes hrefs with the build-time mount, which bun test does not define.
import.meta.env.BASE_URL ??= "/";

const RLO = "‮";

/** Each carries the one character it must be seen to carry. */
const HOSTILE: [string, string][] = [
	[`safe${RLO}txt.sh`, "⟨U+202E⟩"],
	["invoice⁧⁩fdp.sh", "⟨U+2067⟩"],
	["a\u0000b\u001B[31mred", "⟨U+001B⟩"],
	["zero​width", "⟨U+200B⟩"],
	["bom﻿name", "⟨U+FEFF⟩"],
	["tag\u{E0041}chars", "⟨U+E0041⟩"],
	["no break", "⟨U+00A0⟩"],
	["carriage\rreturn", "⟨U+000D⟩"],
	["ź́́́algo", "⟨U+0301⟩"],
	["<img src=x onerror=alert(1)>‭", "⟨U+202D⟩"],
];

/** Anything unseen, in the page as sent. Line breaks and tabs are only layout. */
const unseen = (html: string): string[] =>
	Array.from(html)
		.filter((c) => c !== "\n" && c !== "\t" && INVISIBLE.test(c))
		.map((c) => `U+${c.codePointAt(0)?.toString(16)}`);

function clean(html: string, mark?: string) {
	expect(unseen(html)).toEqual([]);
	expect(/\p{Cs}/u.test(html)).toBe(false);
	expect(html).not.toContain("<img");
	if (mark) expect(html).toContain(mark);
}

describe("text that must be read exactly", () => {
	test.each(HOSTILE)("is written out, never dropped: %#", (text, mark) => {
		const shown = showRaw(text);
		expect(shown).toContain(mark);
		expect(unseen(shown)).toEqual([]);
		// Said twice it says the same: a screen may pass it through again.
		expect(showRaw(shown)).toBe(shown);
		const parts = rawParts(text);
		expect(parts.map((p) => p.text).join("")).toBe(shown);
		expect(parts.some((p) => p.hidden && p.text === mark)).toBe(true);
	});

	test("keeps everything that can be seen, tabs and line breaks too", () => {
		const text = 'a\tb\n"c" ⟨d⟩ “e” 🧪 café 日本語';
		expect(showRaw(text)).toBe(text);
		expect(rawParts(text)).toEqual([{ text, hidden: false }]);
	});

	test("a mark typed into a file is not the mark the screen adds", () => {
		expect(rawParts("x⟨U+202E⟩").some((p) => p.hidden)).toBe(false);
		expect(rawParts(`x${RLO}`).some((p) => p.hidden)).toBe(true);
	});
});

const noop = () => {};

function draw(node: ReactNode, seed: (put: Put) => void = noop): string {
	const queryClient = new QueryClient();
	const client = createTRPCClient<AppRouter>({ links: [] });
	const trpc = createTRPCOptionsProxy<AppRouter>({ client, queryClient });
	seed((key, data) => queryClient.setQueryData(key(trpc), data as never));
	return renderToStaticMarkup(
		<ToastProvider>
			<QueryClientProvider client={queryClient}>
				<TRPCProvider trpcClient={client} queryClient={queryClient}>
					{node}
				</TRPCProvider>
			</QueryClientProvider>
		</ToastProvider>,
	);
}
type Proxy = ReturnType<typeof createTRPCOptionsProxy<AppRouter>>;
type Put = (key: (t: Proxy) => readonly unknown[], data: unknown) => void;

const comment = (body: string) => ({
	id: 1,
	taskId: "MFW-70",
	file: "a",
	line: 1,
	side: "new" as const,
	body,
	resolved: false,
	createdAt: new Date(0),
});

const reviewFile = (path: string, over: Record<string, unknown> = {}) => ({
	key: Buffer.from(path).toString("hex"),
	path,
	oldPath: path,
	status: "modified" as const,
	contentsUnchanged: false,
	oldText: "one\n",
	newText: "two\n",
	binary: false,
	unshown: null,
	paged: false,
	mode: null,
	added: 1,
	removed: 1,
	...over,
});

const unshownFile = (path: string) =>
	reviewFile(path, {
		binary: true,
		oldText: "",
		newText: "",
		unshown: {
			why: "binary",
			old: null,
			new: { mode: "100755", bytes: 9, hash: "f".repeat(40) },
		},
	});

describe("the diff", () => {
	test.each(HOSTILE)("its header, lines and comments %#", (text, mark) => {
		for (const unified of [true, false]) {
			const html = draw(
				<DiffView
					file={reviewFile(text, {
						oldText: `keep\nold ${text.replace(/\n/g, "")}\n`,
						newText: `keep\nnew ${text.replace(/\n/g, "")}\n`,
					})}
					comments={[comment(text)]}
					unified={unified}
					onAdd={noop}
					onResolve={noop}
					onRemove={noop}
				/>,
			);
			clean(html, mark);
		}
	});

	test("a line is drawn in the order it is stored, and a mark is set apart", () => {
		const html = draw(
			<DiffView
				file={reviewFile("run.sh", { newText: `echo ${RLO}hs.exe\n` })}
				comments={[]}
				unified
				onAdd={noop}
				onResolve={noop}
				onRemove={noop}
			/>,
		);
		expect(html).toMatch(
			/<bdo dir="ltr">echo <span[^>]*data-testid="hidden-char"[^>]*>⟨U\+202E⟩<\/span>hs\.exe<\/bdo>/,
		);
		// The header names the file between quotation marks, in stored order too.
		expect(html).toContain('<bdo dir="ltr">“run.sh”</bdo>');
	});

	test.each(HOSTILE)("a file read in parts %#", (text, mark) => {
		const html = draw(
			<PagedDiffView
				path={text}
				page={0}
				pages={2}
				text={`+${text.replace(/\n/g, "")}\n`}
				onPage={noop}
			/>,
		);
		clean(html, mark);
		expect(html).toContain("<bdo");
	});

	test.each(HOSTILE)("a file that cannot be shown %#", (text, mark) => {
		const file = unshownFile(text);
		clean(draw(<UnshownFile file={file} />), mark);
		clean(
			draw(
				<AcknowledgeUnshown
					files={[file]}
					checked={false}
					onChange={noop}
					onOpen={noop}
				/>,
			),
			mark,
		);
	});

	test.each([
		"no_base",
		"not_imported",
		"unreadable",
	] as const)("a change that was not read says only the host's words: %s", (why) => {
		clean(draw(<UnreadableChange why={why} onRetry={noop} />));
	});

	test.each(HOSTILE)("the file list %#", (text, mark) => {
		clean(
			draw(
				<FileList
					files={[reviewFile(text)]}
					comments={[]}
					onSelect={noop}
					wide
				/>,
			),
			mark,
		);
		clean(
			draw(
				<FileList
					files={[reviewFile(text)]}
					comments={[]}
					onSelect={noop}
					wide={false}
				/>,
			),
			mark,
		);
	});

	// Asked of a person when a card's work never landed: the branch is data.
	test.each(HOSTILE)("what closing over unlanded work asks %#", (text) => {
		for (const unreadable of [false, true]) {
			const facts = { unreadable, commits: 2, target: text };
			clean(draw(<CloseUnmergedBody taskId={text} to="done" facts={facts} />));
			const words = closeUnmergedWords(text, "done", facts);
			clean(draw(<p>{words.title}</p>));
			clean(draw(<p>{words.confirm}</p>));
		}
	});

	// Both names of a moved file are the agent's.
	test.each(HOSTILE)("a moved file, by both its names %#", (text, mark) => {
		const moved = {
			status: "renamed" as const,
			oldPath: `was ${text}`,
			oldText: "one\n",
			newText: "one\n",
		};
		const file = reviewFile(text, moved);
		const gone = { ...unshownFile(text), ...moved, oldText: "", newText: "" };
		for (const node of [
			<FileList key="wide" files={[file]} comments={[]} onSelect={noop} wide />,
			<FileList
				key="narrow"
				files={[file]}
				comments={[]}
				onSelect={noop}
				wide={false}
			/>,
			<DiffView
				key="diff"
				file={file}
				comments={[]}
				unified
				onAdd={noop}
				onResolve={noop}
				onRemove={noop}
			/>,
			<UnshownFile key="card" file={gone} />,
			<AcknowledgeUnshown
				key="ack"
				files={[gone]}
				checked={false}
				onChange={noop}
				onOpen={noop}
			/>,
			<FileTitle key="title" file={file} />,
			<PagedDiffView
				key="paged"
				path={text}
				from={`was ${text}`}
				page={0}
				pages={1}
				text={"+a\n"}
				onPage={noop}
			/>,
		]) {
			clean(draw(node), mark);
		}
	});
});

describe("the whole review screen", () => {
	const SHOWN = "a".repeat(40);
	const screen = (text: string) =>
		draw(
			<ReviewPage project="mfw" taskId="MFW-70" onSelectFile={noop} />,
			(put) => {
				const at = { project: "mfw", taskId: "MFW-70" };
				put((t) => t.review.bundle.queryKey(at), {
					taskId: "MFW-70",
					acceptanceCriteria: [`criterion ${text}`],
					baseSha: "1".repeat(40),
					change: { state: "read", commit: SHOWN, moved: false },
					files: [reviewFile(text), unshownFile(`bin ${text}`)],
					checks: [{ name: `check ${text}`, ok: false, detail: text }],
					acceptance: {
						outcome: "accepted",
						detail: `detail ${text}`,
						criteria: [
							{
								criterion: `criterion ${text}`,
								verdict: "met",
								evidence: `evidence ${text}`,
								evidenceClass: "claimed",
							},
						],
					},
					scope: { owns: [`own ${text}`], outside: [`out ${text}`] },
					review: {
						verdict: "merge",
						round: 1,
						mode: "critic",
						reviewerModel: `reviewer ${text}`,
						implementerModel: `worker ${text}`,
						sameModel: false,
					},
					reviewCause: null,
					run: {
						runId: "01RUN",
						attempt: 1,
						model: `model ${text}`,
						durationMs: 1000,
						usage: null,
					},
					mergeJob: null,
					pick: { runId: "01RUN" },
				});
				put((t) => t.review.comments.list.queryKey(at), [comment(text)]);
				put((t) => t.review.verdicts.queryKey(at), {
					round: 1,
					maxRounds: 3,
					verdicts: [
						{
							id: 1,
							verdict: "fix",
							round: 1,
							mode: "critic",
							reviewerModel: `by ${text}`,
							independent: true,
							createdAt: new Date(0),
							findings: [
								{
									file: `finding ${text}`,
									line: 3,
									severity: "major",
									change: `change ${text}`,
								},
							],
						},
					],
				});
				put(
					(t) => t.runs.steps.queryKey({ project: "mfw", runId: "01RUN" }),
					[
						{
							step: "ingest_report",
							result: {
								report: {
									summary: `summary ${text}`,
									notes: `notes ${text}`,
									other: { said: text },
								},
							},
						},
					],
				);
				put((t) => t.tasks.get.queryKey({ project: "mfw", id: "MFW-70" }), {
					id: "MFW-70",
					title: text,
					status: "review",
				});
				put((t) => t.inbox.list.queryKey(), {
					items: [],
					counts: { total: 0, critical: 0, attention: 0 },
				});
			},
		);

	test.each(HOSTILE)("draws nothing hidden %#", (text, mark) => {
		const html = screen(text);
		clean(html, mark);
		// Each of these was drawn, so each was looked at.
		for (const word of [
			"criterion",
			"evidence",
			"check",
			"detail",
			"own",
			"out",
			"reviewer",
			"model",
			"by",
			"finding",
			"change",
			"summary",
			"notes",
			"bin",
		]) {
			expect(html).toContain(`${word} `);
		}
		expect(html).toContain('data-testid="pick-note"');
	});
});

describe("the attempts side by side", () => {
	test.each(HOSTILE)("draws nothing hidden %#", (text, mark) => {
		const group = {
			id: "G1",
			taskId: "T-1",
			kind: "competing",
			selection: "brain",
			status: "selecting",
			winnerRunId: "A1",
			createdBy: "human",
			createdAt: new Date(0),
			closedAt: null,
			selectedBy: {
				decisionId: 1,
				role: "brain",
				reason: `reason ${text}`,
				at: new Date(0),
				runId: "A1",
			},
			attempts: [
				{
					runId: "A1",
					label: `label ${text}`,
					role: `role ${text}`,
					state: "completed",
					activity: null,
					harness: "claude-cli",
					model: `model ${text}`,
					effort: `effort ${text}`,
					host: `host ${text}`,
					startedAt: new Date(0),
					finishedAt: new Date(1000),
					costUsd: 0,
					note: `note ${text}`,
					winner: false,
					checks: [{ name: `check ${text}`, ok: false, detail: text }],
					facts: {
						settled: true,
						verified: true,
						verifyRan: true,
						scopeOutside: 0,
						review: null,
					},
					select: {
						ok: false,
						rejection: {
							code: "other",
							message: `message ${text}`,
							fix: { kind: "ui", text: `fix ${text}` },
						},
					},
				},
			],
		} as unknown as GroupData;
		clean(draw(<GroupCompareView project="mfw" group={group} />), mark);
	});
});

describe("the repository views of a change", () => {
	test.each(HOSTILE)("changed files %#", (text, mark) => {
		const html = draw(
			<ChangedFiles
				rows={[
					{
						path: text,
						oldPath: `old ${text}`,
						label: "modified",
						letter: "M",
						tone: "red",
						similarity: null,
						added: 1,
						deleted: 1,
						binary: false,
					},
				]}
				renderDiff={() => null}
			/>,
		);
		clean(html, mark);
		expect(html).toContain("“");
	});

	test.each(HOSTILE)("a workspace file's diff %#", (text, mark) => {
		const html = draw(
			<FileDiffView
				diff={
					{
						path: "a",
						status: "modified",
						oldText: "one\n",
						newText: `${text.replace(/\n/g, "")}\n`,
						binary: false,
					} as never
				}
				unified
			/>,
		);
		clean(html, mark);
	});
});
