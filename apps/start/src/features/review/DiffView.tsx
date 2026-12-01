import { Check, MessageSquarePlus, Trash2, Undo2 } from "lucide-react";
import { type ReactNode, useMemo, useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import { Textarea } from "~/components/ui/textarea";
import { TipButton, TipSpan } from "~/components/ui/tooltip";
import { cn } from "~/lib/utils";
import { FileName, Said, Stored } from "../../components/Raw";
import { RelativeTime } from "../../components/RelativeTime";
import { ShortcutKbd } from "../../components/ShortcutKbd";
import { useKeyBindings } from "../../lib/keyboard";
import type { RouterOutputs } from "../../lib/trpc";
import { FilePath, statusWords } from "./ChangeFiles";
import type { DiffRow } from "./diff";
import { collapse, countChanges, diffLines, readEndings } from "./diff";

/** The diff, side by side, with comments anchored to a file and line so they render next to the code and the repair prompt gets addresses. */

export type ReviewFile = RouterOutputs["review"]["bundle"]["files"][number];
export type ReviewComment = RouterOutputs["review"]["comments"]["list"][number];

/** The two sides of one file, from a review or the repo view. */
export type DiffFile = Pick<
	ReviewFile,
	"path" | "status" | "oldText" | "newText" | "binary"
> &
	Partial<Pick<ReviewFile, "oldPath" | "contentsUnchanged">> & {
		mode?: ReviewFile["mode"];
	};

export interface DiffViewProps {
	file: DiffFile;
	comments: ReviewComment[];
	unified: boolean;
	onAdd: (input: { line: number; side: "old" | "new"; body: string }) => void;
	onResolve: (id: number, resolved: boolean) => void;
	onRemove: (id: number) => void;
	adding?: boolean;
	/**
	 * Show the diff and any comments, but offer no way to comment (a competing
	 * attempt's diff in the group compare, where nothing is under review yet).
	 */
	readOnly?: boolean;
	/**
	 * Register the `n` / `p` hunk keys. Several diffs side by side (the group
	 * compare) turn this off so the keys are not bound once per column.
	 */
	keys?: boolean;
	/** Replaces the sentence for a file with no text to show. */
	binaryNote?: ReactNode;
}

export function DiffView({
	file,
	comments,
	unified,
	onAdd,
	onResolve,
	onRemove,
	adding = false,
	readOnly = false,
	keys = true,
	binaryNote,
}: DiffViewProps) {
	const read = useMemo(
		() => readEndings(file.oldText, file.newText),
		[file.oldText, file.newText],
	);
	const rows = useMemo(() => diffLines(read.oldText, read.newText), [read]);
	const [expanded, setExpanded] = useState<Set<number>>(() => new Set());
	const blocks = useMemo(() => collapse(rows, 3), [rows]);
	const stats = useMemo(() => countChanges(rows), [rows]);
	const [composer, setComposer] = useState<{
		line: number;
		side: "old" | "new";
	} | null>(null);
	const [draft, setDraft] = useState("");
	const containerRef = useRef<HTMLDivElement | null>(null);
	const hunkRefs = useRef<(HTMLDivElement | null)[]>([]);
	const [hunk, setHunk] = useState(0);

	const byAnchor = useMemo(() => {
		const map = new Map<string, ReviewComment[]>();
		for (const c of comments) {
			const key = `${c.side}:${c.line}`;
			const list = map.get(key) ?? [];
			list.push(c);
			map.set(key, list);
		}
		return map;
	}, [comments]);

	const hunkCount = blocks.filter((b) => b.kind === "rows" && b.changed).length;

	const gotoHunk = (delta: number) => {
		if (hunkCount === 0) return;
		const next = (hunk + delta + hunkCount) % hunkCount;
		setHunk(next);
		hunkRefs.current[next]?.scrollIntoView({ block: "center" });
	};

	useKeyBindings([
		{
			key: "n",
			label: "Next hunk",
			group: "Review",
			enabled: keys && hunkCount > 0,
			run: () => gotoHunk(1),
		},
		{
			key: "p",
			label: "Previous hunk",
			group: "Review",
			enabled: keys && hunkCount > 0,
			run: () => gotoHunk(-1),
		},
	]);

	const modeNote = file.mode ? (
		<Note>
			The file's mode changed, from {file.mode.from} to {file.mode.to}.
		</Note>
	) : null;
	// With no header to carry it, a move is said on its own.
	const moveNote =
		file.status === "renamed" ? (
			<Note>
				<span className="mfw-num break-all whitespace-pre-wrap">
					<FilePath file={file} />
				</span>{" "}
				({statusWords(file)})
			</Note>
		) : null;

	if (file.binary) {
		return (
			<>
				{moveNote}
				{modeNote}
				<Note>
					{binaryNote ?? (
						<>mfw cannot show this file’s contents ({file.status}).</>
					)}
				</Note>
			</>
		);
	}
	if (rows.length === 0 || (modeNote && stats.added + stats.removed === 0)) {
		return (
			<>
				{moveNote}
				{modeNote}
				<Note>No textual change in this file ({statusWords(file)}).</Note>
			</>
		);
	}

	let hunkIndex = -1;

	return (
		<div className="flex min-w-0 flex-col">
			{modeNote}
			{read.note ? <Note>{read.note}</Note> : null}
			<div
				className="flex items-center gap-3 px-2 py-1"
				style={{
					color: "var(--mfw-fg-muted)",
					fontSize: "var(--mfw-text-xs)",
				}}
			>
				{file.status === "renamed" ? (
					// Never cut short: both names are what is being approved.
					<span className="mfw-num min-w-0 break-all whitespace-pre-wrap">
						<FilePath file={file} /> ({statusWords(file)})
					</span>
				) : (
					<TipSpan
						className="mfw-num truncate"
						tip={<FileName shown={file.path} />}
						clipped
					>
						<FileName shown={file.path} />
					</TipSpan>
				)}
				<span className="mfw-num" style={{ color: "var(--mfw-ok)" }}>
					+{stats.added}
				</span>
				<span className="mfw-num" style={{ color: "var(--mfw-critical)" }}>
					−{stats.removed}
				</span>
				<span className="flex-1" />
				{hunkCount > 0 ? (
					<span>
						hunk {Math.min(hunk + 1, hunkCount)} / {hunkCount} · n / p
					</span>
				) : null}
			</div>

			<div
				ref={containerRef}
				className="min-w-0 overflow-x-auto border"
				style={{
					borderColor: "var(--mfw-border)",
					borderRadius: "var(--mfw-radius-sm)",
					background: "var(--mfw-bg-raised)",
					fontFamily: "var(--mfw-font-mono)",
					fontSize: "var(--mfw-text-xs)",
					lineHeight: "var(--mfw-leading-data)",
				}}
			>
				{blocks.map((block, blockIndex) => {
					if (block.kind === "gap") {
						const isOpen = expanded.has(blockIndex);
						if (!isOpen) {
							return (
								<button
									// biome-ignore lint/suspicious/noArrayIndexKey: blocks are positional and immutable per file
									key={blockIndex}
									type="button"
									className="mfw-focus flex w-full items-center gap-2 px-2 py-1"
									style={{
										background: "var(--mfw-bg-inset)",
										color: "var(--mfw-fg-faint)",
									}}
									onClick={() =>
										setExpanded((prev) => new Set(prev).add(blockIndex))
									}
								>
									… {block.rows.length} unchanged lines, click to expand
								</button>
							);
						}
						return (
							<Rows
								// biome-ignore lint/suspicious/noArrayIndexKey: blocks are positional and immutable per file
								key={blockIndex}
								rows={block.rows}
								unified={unified}
								byAnchor={byAnchor}
								composer={composer}
								setComposer={setComposer}
								draft={draft}
								setDraft={setDraft}
								onAdd={onAdd}
								onResolve={onResolve}
								onRemove={onRemove}
								adding={adding}
								readOnly={readOnly}
							/>
						);
					}
					if (block.changed) hunkIndex += 1;
					const myHunk = block.changed ? hunkIndex : -1;
					return (
						<div
							// biome-ignore lint/suspicious/noArrayIndexKey: blocks are positional and immutable per file
							key={blockIndex}
							ref={(node) => {
								if (myHunk >= 0) hunkRefs.current[myHunk] = node;
							}}
						>
							<Rows
								rows={block.rows}
								unified={unified}
								byAnchor={byAnchor}
								composer={composer}
								setComposer={setComposer}
								draft={draft}
								setDraft={setDraft}
								onAdd={onAdd}
								onResolve={onResolve}
								onRemove={onRemove}
								adding={adding}
								readOnly={readOnly}
							/>
						</div>
					);
				})}
			</div>
		</div>
	);
}

interface RowsProps {
	rows: DiffRow[];
	unified: boolean;
	byAnchor: Map<string, ReviewComment[]>;
	composer: { line: number; side: "old" | "new" } | null;
	setComposer: (c: { line: number; side: "old" | "new" } | null) => void;
	draft: string;
	setDraft: (v: string) => void;
	onAdd: (input: { line: number; side: "old" | "new"; body: string }) => void;
	onResolve: (id: number, resolved: boolean) => void;
	onRemove: (id: number) => void;
	adding: boolean;
	readOnly: boolean;
}

function Rows(props: RowsProps) {
	const { rows, unified } = props;
	return (
		<div className="min-w-fit">
			{rows.map((row) => (
				<div key={`${row.oldLine ?? "-"}:${row.newLine ?? "-"}:${row.kind}`}>
					{unified ? (
						<UnifiedRow row={row} {...props} />
					) : (
						<SplitRow row={row} {...props} />
					)}
					<Threads row={row} {...props} />
				</div>
			))}
		</div>
	);
}

const ROW_BG: Record<DiffRow["kind"], { left?: string; right?: string }> = {
	context: {},
	add: { right: "var(--mfw-diff-add-bg)" },
	del: { left: "var(--mfw-diff-del-bg)" },
	change: {
		left: "var(--mfw-diff-del-bg)",
		right: "var(--mfw-diff-add-bg)",
	},
};

function SplitRow({
	row,
	setComposer,
	readOnly,
}: RowsProps & { row: DiffRow }) {
	const bg = ROW_BG[row.kind];
	return (
		<div className="grid grid-cols-2">
			<Side
				line={row.oldLine}
				text={row.oldText}
				open={row.oldOpen}
				background={bg.left}
				onComment={
					readOnly || row.oldLine === null
						? undefined
						: () => setComposer({ line: row.oldLine as number, side: "old" })
				}
				borderRight
			/>
			<Side
				line={row.newLine}
				text={row.newText}
				open={row.newOpen}
				background={bg.right}
				onComment={
					readOnly || row.newLine === null
						? undefined
						: () => setComposer({ line: row.newLine as number, side: "new" })
				}
			/>
		</div>
	);
}

function UnifiedRow({
	row,
	setComposer,
	readOnly,
}: RowsProps & { row: DiffRow }) {
	if (row.kind === "change") {
		return (
			<>
				<Side
					line={row.oldLine}
					text={row.oldText}
					open={row.oldOpen}
					background="var(--mfw-diff-del-bg)"
					marker="−"
					onComment={
						readOnly
							? undefined
							: () => setComposer({ line: row.oldLine as number, side: "old" })
					}
				/>
				<Side
					line={row.newLine}
					text={row.newText}
					open={row.newOpen}
					background="var(--mfw-diff-add-bg)"
					marker="+"
					onComment={
						readOnly
							? undefined
							: () => setComposer({ line: row.newLine as number, side: "new" })
					}
				/>
			</>
		);
	}
	const isAdd = row.kind === "add";
	const isDel = row.kind === "del";
	return (
		<Side
			line={isDel ? row.oldLine : row.newLine}
			text={isDel ? row.oldText : row.newText}
			open={isDel ? row.oldOpen : row.newOpen}
			background={
				isAdd
					? "var(--mfw-diff-add-bg)"
					: isDel
						? "var(--mfw-diff-del-bg)"
						: undefined
			}
			marker={isAdd ? "+" : isDel ? "−" : " "}
			onComment={
				readOnly
					? undefined
					: () => {
							const side = isDel ? "old" : "new";
							const line = isDel ? row.oldLine : row.newLine;
							if (line !== null) setComposer({ line, side });
						}
			}
		/>
	);
}

function Side({
	line,
	text,
	open = false,
	background,
	onComment,
	borderRight = false,
	marker,
}: {
	line: number | null;
	text: string | null;
	/** The file's last line, with no line break after it. */
	open?: boolean;
	background?: string;
	onComment?: () => void;
	borderRight?: boolean;
	marker?: string;
}) {
	return (
		<div
			className={cn("flex min-w-0", borderRight && "border-r")}
			style={{ background, borderColor: "var(--mfw-border)" }}
		>
			<TipButton
				type="button"
				disabled={!onComment}
				tip={onComment ? "Comment on this line" : undefined}
				aria-label={line === null ? undefined : `Comment on line ${line}`}
				onClick={onComment}
				className="mfw-focus mfw-num w-12 shrink-0 px-1 text-right select-none disabled:cursor-default"
				style={{
					color: "var(--mfw-fg-faint)",
					background:
						"color-mix(in oklch, var(--mfw-bg-inset) 60%, transparent)",
				}}
			>
				{line ?? ""}
			</TipButton>
			{marker ? (
				<span
					aria-hidden
					className="w-3 shrink-0 text-center"
					style={{ color: "var(--mfw-fg-faint)" }}
				>
					{marker}
				</span>
			) : null}
			{/*
			 * No `overflow-x-auto` or `min-w-0` here: together they gave every line its
			 * own scrollbar. Without them the widest line sizes the block and the
			 * bordered container scrolls all rows at once. `flex-1` lets short lines
			 * paint their add/delete background across the column.
			 */}
			<pre className="min-w-0 flex-1 px-2 whitespace-pre-wrap break-all">
				<Stored text={text ?? ""} />
			</pre>
			{open ? (
				<span
					className="shrink-0 self-end px-2"
					style={{ color: "var(--mfw-fg-faint)" }}
				>
					no line break at the end
				</span>
			) : null}
		</div>
	);
}

function Threads({
	row,
	byAnchor,
	composer,
	setComposer,
	draft,
	setDraft,
	onAdd,
	onResolve,
	onRemove,
	adding,
}: RowsProps & { row: DiffRow }) {
	const anchors: { side: "old" | "new"; line: number }[] = [];
	if (row.oldLine !== null) anchors.push({ side: "old", line: row.oldLine });
	if (row.newLine !== null) anchors.push({ side: "new", line: row.newLine });

	const nodes = anchors.flatMap(({ side, line }) => {
		const thread = byAnchor.get(`${side}:${line}`) ?? [];
		const isComposing = composer?.side === side && composer.line === line;
		if (thread.length === 0 && !isComposing) return [];
		return [
			<div
				key={`${side}:${line}`}
				className="border-y px-2 py-1.5"
				style={{
					borderColor: "var(--mfw-border)",
					background: "var(--mfw-bg-subtle)",
					fontFamily: "var(--mfw-font-ui)",
					fontSize: "var(--mfw-text-xs)",
				}}
			>
				<div
					className="mb-1 flex items-center gap-1"
					style={{ color: "var(--mfw-fg-faint)" }}
				>
					<MessageSquarePlus aria-hidden className="size-3" />
					line {line} ({side})
				</div>
				{thread.map((c) => (
					<div key={c.id} className="mb-1 flex items-start gap-2">
						<div className="min-w-0 flex-1">
							<div
								className="break-words whitespace-pre-wrap"
								style={{
									color: c.resolved ? "var(--mfw-fg-faint)" : "var(--mfw-fg)",
									textDecoration: c.resolved ? "line-through" : undefined,
								}}
							>
								<Said text={c.body} />
							</div>
							<div style={{ color: "var(--mfw-fg-faint)" }}>
								<RelativeTime value={c.createdAt} />
								{c.resolved ? " · resolved" : ""}
							</div>
						</div>
						<Button
							size="icon-xs"
							variant="ghost"
							aria-label={c.resolved ? "Reopen comment" : "Resolve comment"}
							title={c.resolved ? "Reopen" : "Resolve"}
							onClick={() => onResolve(c.id, !c.resolved)}
						>
							{c.resolved ? <Undo2 aria-hidden /> : <Check aria-hidden />}
						</Button>
						<Button
							size="icon-xs"
							variant="ghost"
							aria-label="Delete comment"
							onClick={() => onRemove(c.id)}
						>
							<Trash2 aria-hidden />
						</Button>
					</div>
				))}
				{isComposing ? (
					<form
						className="flex flex-col gap-1"
						onSubmit={(e) => {
							e.preventDefault();
							const body = draft.trim();
							if (!body) return;
							onAdd({ line, side, body });
							setDraft("");
							setComposer(null);
						}}
					>
						<Textarea
							autoFocus
							rows={2}
							value={draft}
							placeholder="What needs to change here?"
							onChange={(e) => setDraft(e.target.value)}
							onKeyDown={(e) => {
								if (e.key === "Escape") {
									e.stopPropagation();
									setComposer(null);
									setDraft("");
								}
								if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
									const body = draft.trim();
									if (!body) return;
									onAdd({ line, side, body });
									setDraft("");
									setComposer(null);
								}
							}}
						/>
						<div className="flex items-center gap-2">
							<Button
								type="submit"
								size="xs"
								disabled={adding || draft.trim().length === 0}
							>
								Comment
							</Button>
							<Button
								type="button"
								size="xs"
								variant="ghost"
								onClick={() => {
									setComposer(null);
									setDraft("");
								}}
							>
								Cancel
							</Button>
							<span style={{ color: "var(--mfw-fg-faint)" }}>
								<ShortcutKbd keys="mod+Enter" bordered={false} /> to submit
							</span>
						</div>
					</form>
				) : null}
			</div>,
		];
	});

	if (nodes.length === 0) return null;
	return <>{nodes}</>;
}

function Note({ children }: { children: ReactNode }) {
	return (
		<div
			className="p-3"
			style={{
				color: "var(--mfw-fg-muted)",
				background: "var(--mfw-bg-subtle)",
				borderRadius: "var(--mfw-radius-sm)",
			}}
		>
			{children}
		</div>
	);
}
