import { isPlainSentence } from "@mfw/daemon/lead/plain-errors";
import { useQuery } from "@tanstack/react-query";
import { FileX2 } from "lucide-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { LoadingRows } from "../../components/Loading";
import { FileName, Stored } from "../../components/Raw";
import { type RouterOutputs, useTRPC } from "../../lib/trpc";

/**
 * The files a side-by-side diff cannot hold: one too large for a screen, read
 * in parts that together are its whole diff, and one whose contents cannot be
 * shown at all, which is said file by file and which an approval has to name.
 * File names arrive from the host with every hidden character written out, and
 * are always drawn between quotation marks.
 */

type BundleFile = RouterOutputs["review"]["bundle"]["files"][number];
type Unshown = NonNullable<BundleFile["unshown"]>;
type Side = Unshown["old"];

const muted = { color: "var(--mfw-fg-muted)" } as const;
const frame = {
	borderColor: "var(--mfw-border)",
	borderRadius: "var(--mfw-radius-sm)",
	background: "var(--mfw-bg-raised)",
} as const;

const UNSHOWN_KIND: Record<Unshown["why"], string> = {
	binary: "binary",
	submodule: "submodule",
	too_large: "over 16 MiB",
};

const UNSHOWN_WHY: Record<Unshown["why"], string> = {
	binary: "It is not text, so there are no lines to show.",
	submodule:
		"It is a submodule: the files it points at are not part of this change.",
	too_large: "It is over 16 MiB, which is more than this screen can hold.",
};

/** What a file's title is drawn from. */
export type NamedFile = Pick<BundleFile, "path" | "status"> &
	Partial<Pick<BundleFile, "oldPath" | "contentsUnchanged" | "paged">>;

/** Where a moved file came from; null for one that stayed. */
const movedFrom = (file: NamedFile): string | null =>
	file.status === "renamed" ? (file.oldPath ?? null) : null;

/** A file's status in words: a move says whether anything else changed. */
export const statusWords = (file: NamedFile): string =>
	movedFrom(file) === null
		? file.status
		: file.contentsUnchanged
			? "moved, contents unchanged"
			: "moved";

/** Said wherever files are chosen, of one too long for a single screen. */
const LONG_WORDS = "long, in parts";

/** What a list of files says beside a name: a move, and a long file. */
export const fileMarks = (file: NamedFile): string[] => [
	...(movedFrom(file) === null ? [] : [statusWords(file)]),
	...(file.paged ? [LONG_WORDS] : []),
];

/**
 * A file's name, and for a moved one where it was: moving a file takes it from
 * there, so the new name alone would not say what approving it removes.
 */
export function FilePath({ file }: { file: NamedFile }) {
	const from = movedFrom(file);
	return from === null ? (
		<FileName shown={file.path} />
	) : (
		<>
			<FileName shown={from} /> → <FileName shown={file.path} />
		</>
	);
}

/** A file's name with its marks, as the title of a section. */
export function FileTitle({ file }: { file: NamedFile }) {
	const marks = fileMarks(file);
	return (
		<>
			<FilePath file={file} />
			{marks.length > 0 ? (
				<span style={muted}> ({marks.join("; ")})</span>
			) : null}
		</>
	);
}

function SideFacts({ label, side }: { label: string; side: Side }) {
	return (
		<div className="flex min-w-0 flex-wrap gap-x-2">
			<dt style={muted}>{label}</dt>
			<dd className="mfw-num m-0 min-w-0 break-all">
				{side
					? `mode ${side.mode}, ${
							side.bytes === null ? "size unknown" : `${side.bytes} bytes`
						}, hash ${side.hash}`
					: "no file"}
			</dd>
		</div>
	);
}

export function UnshownFile({ file }: { file: BundleFile }) {
	const unshown = file.unshown;
	if (!unshown) return null;
	const side = unshown.new ?? unshown.old;
	return (
		<div
			data-testid="unshown-file"
			className="flex min-w-0 flex-col gap-1 border p-3"
			style={{ ...frame, borderColor: "var(--mfw-warn)" }}
		>
			<strong className="flex items-center gap-2">
				<FileX2 aria-hidden className="size-4 shrink-0" />
				mfw cannot show this file’s contents
			</strong>
			<span className="mfw-num break-all whitespace-pre-wrap">
				<FilePath file={file} /> ({statusWords(file)},{" "}
				{UNSHOWN_KIND[unshown.why]})
			</span>
			<span style={muted}>{UNSHOWN_WHY[unshown.why]}</span>
			<dl className="m-0 flex flex-col">
				<SideFacts label="Before" side={unshown.old} />
				<SideFacts label="After" side={unshown.new} />
			</dl>
			{side && unshown.why !== "submodule" ? (
				<span style={muted}>
					To read it yourself, in the project folder:{" "}
					<code className="break-all">git cat-file -p {side.hash}</code>
				</span>
			) : null}
		</div>
	);
}

const LINE_BG: Record<string, string | undefined> = {
	"+": "var(--mfw-diff-add-bg)",
	"-": "var(--mfw-diff-del-bg)",
	"@": "var(--mfw-bg-inset)",
};

/** One part of a paged file, from data alone. */
export function PagedDiffView({
	path,
	from,
	contentsUnchanged = false,
	page,
	pages,
	text,
	onPage,
}: {
	path: string;
	/** Where a moved file was. */
	from?: string;
	contentsUnchanged?: boolean;
	/** From 0. */
	page: number;
	pages: number;
	text: string;
	onPage: (page: number) => void;
}) {
	const read = text.split("\n");
	if (read.at(-1) === "") read.pop();
	// Said once when every line of a file in this part ends the same way; where
	// they differ, each carriage return is written out.
	const ofFile = read.filter((line) => /^[-+ ]/.test(line));
	const crlf = ofFile.length > 0 && ofFile.every((line) => line.endsWith("\r"));
	const lines = crlf
		? read.map((line) => (/^[-+ ]/.test(line) ? line.slice(0, -1) : line))
		: read;
	const go = (label: string, to: number, off: boolean) => (
		<Button
			size="xs"
			variant="outline"
			disabled={off}
			onClick={() => onPage(to)}
		>
			{label}
		</Button>
	);
	const named: NamedFile =
		from === undefined
			? { path, status: "modified" }
			: { path, status: "renamed", oldPath: from, contentsUnchanged };
	return (
		<div className="flex min-w-0 flex-col gap-1" data-testid="paged-diff">
			<span className="mfw-num break-all whitespace-pre-wrap">
				<FileTitle file={named} />
			</span>
			<span style={muted}>
				Too long for one screen. Its whole diff is in {pages} part
				{pages === 1 ? "" : "s"}; nothing is left out.
			</span>
			{crlf ? (
				<span style={muted}>
					Every line in this part ends with CRLF, so that is not drawn on each.
				</span>
			) : null}
			<div className="flex flex-wrap items-center gap-2">
				<span className="mfw-num" data-testid="page-position">
					Part {page + 1} of {pages}
				</span>
				{go("First", 0, page === 0)}
				{go("Previous part", page - 1, page === 0)}
				{go("Next part", page + 1, page >= pages - 1)}
				{go("Last", pages - 1, page >= pages - 1)}
			</div>
			<div
				className="max-h-[70vh] min-w-0 overflow-auto border"
				style={{
					...frame,
					fontFamily: "var(--mfw-font-mono)",
					fontSize: "var(--mfw-text-xs)",
					lineHeight: "var(--mfw-leading-data)",
				}}
			>
				{lines.map((line, i) => (
					<pre
						// biome-ignore lint/suspicious/noArrayIndexKey: a part's lines never move
						key={i}
						className="m-0 px-2 whitespace-pre-wrap break-all"
						style={{ background: LINE_BG[line[0] ?? ""] }}
					>
						<Stored text={line || " "} />
					</pre>
				))}
			</div>
		</div>
	);
}

export function PagedDiff({
	project,
	taskId,
	runId,
	commit,
	file,
}: {
	project: string;
	taskId: string;
	runId?: string;
	commit: string;
	file: BundleFile;
}) {
	const trpc = useTRPC();
	const [page, setPage] = useState(0);
	const part = useQuery(
		trpc.review.page.queryOptions({
			project,
			taskId,
			...(runId ? { runId } : {}),
			commit,
			key: file.key,
			page,
		}),
	);
	if (part.isPending) return <LoadingRows rows={8} />;
	if (part.error) {
		// Only the host's own sentence is repeated.
		const said = isPlainSentence(part.error.message)
			? part.error.message
			: "The server did not send this part.";
		return (
			<div role="alert" className="flex flex-col items-start gap-2 border p-3">
				<strong>This part of the file could not be read</strong>
				<span style={muted}>{said} It is not an empty part.</span>
				<Button size="xs" variant="outline" onClick={() => void part.refetch()}>
					Read it again
				</Button>
			</div>
		);
	}
	return (
		<PagedDiffView
			path={file.path}
			{...(file.status === "renamed"
				? { from: file.oldPath, contentsUnchanged: file.contentsUnchanged }
				: {})}
			page={part.data.page}
			pages={part.data.pages}
			text={part.data.text}
			onPage={setPage}
		/>
	);
}

/** What one acknowledgement covers: these files of this commit, and no others. */
export const acknowledgementOf = (
	commit: string,
	files: readonly BundleFile[],
): string => `${commit}:${files.map((f) => f.key).join(",")}`;

export function AcknowledgeUnshown({
	files,
	checked,
	onChange,
	onOpen,
}: {
	/** The files that cannot be shown. */
	files: readonly BundleFile[];
	checked: boolean;
	onChange: (checked: boolean) => void;
	onOpen?: (key: string) => void;
}) {
	if (files.length === 0) return null;
	const one = files.length === 1;
	return (
		<fieldset
			data-testid="acknowledge-unshown"
			className="m-0 flex w-full min-w-0 flex-col gap-1 border p-2"
			style={{ ...frame, borderColor: "var(--mfw-warn)" }}
		>
			<legend className="px-1">
				{files.length} file{one ? "" : "s"} cannot be shown
			</legend>
			<ul className="mfw-num m-0 max-h-24 list-none overflow-auto p-0">
				{files.map((f) => (
					<li key={f.key} className="break-all whitespace-pre-wrap">
						{onOpen ? (
							<button
								type="button"
								className="mfw-focus border-0 bg-transparent p-0 text-left underline"
								onClick={() => onOpen(f.key)}
							>
								<FilePath file={f} />
							</button>
						) : (
							<FilePath file={f} />
						)}{" "}
						<span style={muted}>
							{statusWords(f)}
							{f.unshown ? `, ${UNSHOWN_KIND[f.unshown.why]}` : ""}
						</span>
					</li>
				))}
			</ul>
			<label className="flex items-start gap-2">
				<input
					type="checkbox"
					data-testid="acknowledge-unshown-check"
					className="mfw-focus mt-0.5 size-4 shrink-0"
					checked={checked}
					onChange={(e) => onChange(e.target.checked)}
				/>
				<span>
					I have not been shown what is in {one ? "the file" : "the files"}{" "}
					named above, and I approve {one ? "it" : "them"} anyway.
				</span>
			</label>
		</fieldset>
	);
}
