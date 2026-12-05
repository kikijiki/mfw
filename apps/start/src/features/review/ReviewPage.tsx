import { showName, showRaw } from "@mfw/daemon/lead/quote-data";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	ArrowLeft,
	CircleCheck,
	CircleX,
	FileDiff,
	ScrollText,
} from "lucide-react";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "~/components/ui/dialog";
import { Textarea } from "~/components/ui/textarea";
import { TipLi, TipSpan } from "~/components/ui/tooltip";
import { cn } from "~/lib/utils";
import { AppLink } from "../../components/AppLink";
import { Cost, Duration, Mono, Tokens } from "../../components/Cost";
import { Empty } from "../../components/Empty";
import { ErrorState } from "../../components/ErrorState";
import { LoadingRows } from "../../components/Loading";
import { Chip, Field, Page, PageHeader, Panel } from "../../components/Page";
import { FileName, Quoted, Said, Stored } from "../../components/Raw";
import { useKeyBindings } from "../../lib/keyboard";
import { useGo, useWideViewport } from "../../lib/nav";
import { useToast } from "../../lib/toast";
import type { RouterOutputs } from "../../lib/trpc";
import { useTRPC } from "../../lib/trpc";
import { href } from "../../routes";
import {
	AcknowledgeUnshown,
	acknowledgementOf,
	FilePath,
	fileMarks,
	PagedDiff,
	statusWords,
	UnshownFile,
} from "./ChangeFiles";
import {
	ChangeAlert,
	LandingKeepsFailing,
	MOVED_SENTENCE,
	UnreadableChange,
} from "./ChangeState";
import {
	ChangedChecks,
	LandingChecksPanel,
	readKeyOf,
	useReadTick,
} from "./CheckPlanPanel";
import {
	CANCELS_HINT,
	DecisionBar,
	decisionFor,
	HeldNote,
	PickNote,
} from "./DecisionBar";
import { DiffView } from "./DiffView";
import { nextAfterDecision, reviewQueue, stepReview } from "./navigation";
import { ReviewCauseChip } from "./ReviewCauseChip";
import { ReviewTitle } from "./ReviewTitle";
import { approvalOf, approveKey } from "./reviewApproval";
import { VerdictChip, VerdictHistory } from "./VerdictHistory";

/**
 * REVIEW: diff, verification, acceptance verdict, agent report, cost and
 * comments on one screen. Rejection requires a reason and previews the repair
 * brief (`review.repairBrief`).
 */

const MIN_REASON = 10;

/** What the scrolling area carries so that it takes the keys that scroll. */
const SCROLLS = {
	tabIndex: 0,
	role: "region",
	"aria-label": "The change under review",
} as const;

/**
 * The review screen, mountable as the task inspector's Changes tab. All of
 * its navigation is props: it never reads or writes the URL itself, so the
 * dock, the sheet and the full page can each decide what "next" means.
 */
export function ReviewPage({
	project,
	taskId,
	selectedFile,
	onSelectFile,
	onOpenTask,
	onDecided,
	embedded = false,
}: {
	project: string;
	taskId: string;
	selectedFile?: string;
	onSelectFile: (path: string | undefined) => void;
	/** `[` / `]` walked the review queue to another task. */
	onOpenTask?: (taskId: string) => void;
	/**
	 * Approve or reject landed. `next` is the next task waiting for review in
	 * this project, or null when the queue is empty.
	 */
	onDecided?: (next: { taskId: string } | null) => void;
	/** Mounted inside the inspector: no page chrome of its own, and the narrow layout. */
	embedded?: boolean;
}) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const go = useGo();
	const { toast } = useToast();
	const wideViewport = useWideViewport();
	const wide = wideViewport && !embedded;

	const bundle = useQuery(trpc.review.bundle.queryOptions({ project, taskId }));
	const comments = useQuery(
		trpc.review.comments.list.queryOptions({ project, taskId }),
	);
	const task = useQuery(trpc.tasks.get.queryOptions({ project, id: taskId }));
	const inbox = useQuery(trpc.inbox.list.queryOptions());
	const [rejectOpen, setRejectOpen] = useState(false);

	// What can still be decided: nothing once the work is landing or has
	// landed; while an approval waits, only taking it back. A change that could
	// not be read is never approved.
	const change = bundle.data?.change;
	/** The commit on screen, which an approval names. */
	const shown = change?.state === "read" ? change.commit : null;

	const files = useMemo(() => bundle.data?.files ?? [], [bundle.data]);
	// An approval of what cannot be shown names it, for this commit alone.
	const unshown = useMemo(() => files.filter((f) => f.unshown), [files]);
	const owed = shown ? acknowledgementOf(shown, unshown) : "";
	const [acknowledged, setAcknowledged] = useState<string | null>(null);
	const unacknowledged = unshown.length > 0 && acknowledged !== owed;
	/** An approval names these checks. Null: they cannot be read. */
	const plan = bundle.data?.checkPlan ?? null;
	/** The attempt picked for the task, while the pick stands. */
	const pick = bundle.data?.pick ?? null;
	const picked = pick !== null && pick.runId === bundle.data?.run?.runId;
	const decision = decisionFor(
		task.data?.status,
		bundle.data?.mergeJob ?? null,
		change,
		unacknowledged,
		shown !== null && plan === null,
		pick !== null && !picked,
	);
	/** An approval is still to be given, so what it must name is asked. */
	const asks =
		decision.approve !== "none" && !decision.approved && shown !== null;
	// Shown only while there is still something to decide about it.
	const changedPlan = asks && plan?.changed ? plan : null;
	const readKey = changedPlan ? readKeyOf(taskId, changedPlan) : null;
	/** The owner's tick under the new checks: Approve waits for it. */
	const { unread, setRead } = useReadTick(readKey);
	const owedRef = useRef<HTMLDivElement | null>(null);
	const showOwed = () => {
		owedRef.current?.scrollIntoView({ block: "start" });
		owedRef.current?.querySelector("input")?.focus({ preventScroll: true });
	};
	// A link may carry the key, or an older one the path.
	const activeFile =
		files.find((f) => f.key === selectedFile) ??
		files.find((f) => f.path === selectedFile) ??
		files[0] ??
		null;
	const fileComments = (comments.data ?? []).filter(
		(c) => c.file === activeFile?.path,
	);
	const unresolved = (comments.data ?? []).filter((c) => !c.resolved);

	// The queue is this project's review items in `inbox.list`, the same list
	// the needs count is made of.
	const queue = useMemo(
		() => reviewQueue(inbox.data?.items, project),
		[inbox.data, project],
	);
	const position = queue.findIndex((i) => i.taskId === taskId);

	const goToQueue = (delta: number) => {
		const next = stepReview(queue, taskId, delta);
		if (next) onOpenTask?.(next.taskId);
	};

	/** Hand over to whoever mounted us once this item leaves the queue. */
	const afterDecision = () => {
		onDecided?.(nextAfterDecision(queue, taskId));
	};

	const dropInboxItem = () => {
		const key = trpc.inbox.list.queryKey();
		const previous = queryClient.getQueryData(key);
		queryClient.setQueryData(key, (data) => {
			if (!data) return data;
			const gone = data.items.find(
				(i) =>
					i.kind === "review" && i.taskId === taskId && i.project === project,
			);
			if (!gone) return data;
			return {
				items: data.items.filter((i) => i.id !== gone.id),
				counts: {
					total: data.counts.total - 1,
					critical: data.counts.critical,
					attention: data.counts.attention - 1,
				},
			};
		});
		return previous;
	};

	const refreshDecision = () =>
		queryClient.invalidateQueries(
			trpc.review.bundle.queryFilter({ project, taskId }),
		);

	const approve = useMutation(
		trpc.tasks.approve.mutationOptions({
			meta: { label: "Approve" },
			onMutate: async () => {
				await queryClient.cancelQueries(trpc.inbox.list.queryFilter());
				return { previous: dropInboxItem() };
			},
			onError: (_err, _vars, ctx) => {
				if (ctx?.previous)
					queryClient.setQueryData(trpc.inbox.list.queryKey(), ctx.previous);
			},
			// No toast: whether it is waiting, paused, landed or withdrawn is the
			// decision bar's to say, from the job as it is now.
			onSuccess: () => afterDecision(),
			onSettled: () => {
				void queryClient.invalidateQueries(trpc.inbox.list.queryFilter());
				void queryClient.invalidateQueries(
					trpc.tasks.get.queryFilter({ project, id: taskId }),
				);
				void queryClient.invalidateQueries(
					trpc.tasks.list.queryFilter({ project }),
				);
				// What can still be decided, without waiting for the live channel;
				// and a refusal says the change or its checks moved: show them as
				// they are.
				void refreshDecision();
			},
		}),
	);
	/**
	 * Approving names what is on screen: the commit, the files that cannot be
	 * shown, and the checks. Any of them moved since, and it is refused.
	 */
	const approveShown = () => {
		const named = approvalOf({
			project,
			taskId,
			shown,
			plan,
			unshown,
			unacknowledged,
			unread,
		});
		if (named) approve.mutate(named);
	};

	const reject = useMutation(
		trpc.tasks.reject.mutationOptions({
			meta: { label: "Reject" },
			onMutate: async () => {
				await queryClient.cancelQueries(trpc.inbox.list.queryFilter());
				const previousInbox = dropInboxItem();
				const listFilter = trpc.tasks.list.queryFilter({ project });
				await queryClient.cancelQueries(listFilter);
				const previousLists =
					queryClient.getQueriesData<RouterOutputs["tasks"]["list"]>(
						listFilter,
					);
				for (const [key, rows] of previousLists) {
					if (!Array.isArray(rows)) continue;
					queryClient.setQueryData(key, (current: typeof rows | undefined) =>
						current?.map((row) =>
							row.id === taskId ? { ...row, status: "ready" as const } : row,
						),
					);
				}
				return { previousInbox, previousLists };
			},
			onError: (_err, _vars, ctx) => {
				if (ctx?.previousInbox)
					queryClient.setQueryData(
						trpc.inbox.list.queryKey(),
						ctx.previousInbox,
					);
				for (const [key, rows] of ctx?.previousLists ?? []) {
					queryClient.setQueryData(key, rows);
				}
			},
			onSuccess: () => {
				setRejectOpen(false);
				toast({
					tone: "success",
					title: "Sent back for repair",
					description:
						"Your reason and every unresolved comment go to the agent.",
				});
				afterDecision();
			},
			onSettled: () => {
				void queryClient.invalidateQueries(trpc.inbox.list.queryFilter());
				void queryClient.invalidateQueries(
					trpc.tasks.list.queryFilter({ project }),
				);
				void queryClient.invalidateQueries(
					trpc.tasks.get.queryFilter({ project, id: taskId }),
				);
				void refreshDecision();
			},
		}),
	);

	const addComment = useMutation(
		trpc.review.comments.add.mutationOptions({
			meta: { label: "Add comment" },
			onMutate: async (vars) => {
				const key = trpc.review.comments.list.queryKey({ project, taskId });
				await queryClient.cancelQueries(
					trpc.review.comments.list.queryFilter({ project, taskId }),
				);
				const previous = queryClient.getQueryData(key);
				queryClient.setQueryData(key, (rows) => [
					...(rows ?? []),
					{
						// Negative id: provisional, never collides with a real row.
						id: -Date.now(),
						taskId,
						file: vars.file,
						line: vars.line,
						side: vars.side ?? "new",
						body: vars.body,
						resolved: false,
						createdAt: new Date(),
					},
				]);
				return { previous };
			},
			onError: (_err, _vars, ctx) => {
				if (ctx?.previous)
					queryClient.setQueryData(
						trpc.review.comments.list.queryKey({ project, taskId }),
						ctx.previous,
					);
			},
			onSettled: () => {
				void queryClient.invalidateQueries(
					trpc.review.comments.list.queryFilter({ project, taskId }),
				);
			},
		}),
	);

	const resolveComment = useMutation(
		trpc.review.comments.resolve.mutationOptions({
			meta: { label: "Resolve comment" },
			onMutate: async (vars) => {
				const key = trpc.review.comments.list.queryKey({ project, taskId });
				await queryClient.cancelQueries(
					trpc.review.comments.list.queryFilter({ project, taskId }),
				);
				const previous = queryClient.getQueryData(key);
				queryClient.setQueryData(key, (rows) =>
					rows?.map((c) =>
						c.id === vars.id ? { ...c, resolved: vars.resolved } : c,
					),
				);
				return { previous };
			},
			onError: (_err, _vars, ctx) => {
				if (ctx?.previous)
					queryClient.setQueryData(
						trpc.review.comments.list.queryKey({ project, taskId }),
						ctx.previous,
					);
			},
			onSettled: () => {
				void queryClient.invalidateQueries(
					trpc.review.comments.list.queryFilter({ project, taskId }),
				);
			},
		}),
	);

	const removeComment = useMutation(
		trpc.review.comments.remove.mutationOptions({
			meta: { label: "Delete comment" },
			onMutate: async (vars) => {
				const key = trpc.review.comments.list.queryKey({ project, taskId });
				await queryClient.cancelQueries(
					trpc.review.comments.list.queryFilter({ project, taskId }),
				);
				const previous = queryClient.getQueryData(key);
				queryClient.setQueryData(key, (rows) =>
					rows?.filter((c) => c.id !== vars.id),
				);
				return { previous };
			},
			onError: (_err, _vars, ctx) => {
				if (ctx?.previous)
					queryClient.setQueryData(
						trpc.review.comments.list.queryKey({ project, taskId }),
						ctx.previous,
					);
			},
			onSettled: () => {
				void queryClient.invalidateQueries(
					trpc.review.comments.list.queryFilter({ project, taskId }),
				);
			},
		}),
	);

	const fileIndex = files.findIndex((f) => f.key === activeFile?.key);

	useKeyBindings([
		approveKey({
			approvable: decision.approve === "on",
			pending: approve.isPending,
			rejectOpen,
			unread,
			run: approveShown,
		}),
		{
			key: "r",
			label: "Reject…",
			group: "Review",
			enabled: decision.reject === "on" && !rejectOpen,
			run: () => setRejectOpen(true),
		},
		{
			key: "[",
			label: "Previous in queue",
			group: "Review",
			run: () => goToQueue(-1),
		},
		{
			key: "]",
			label: "Next in queue",
			group: "Review",
			run: () => goToQueue(1),
		},
		{
			key: "j",
			label: "Next file",
			group: "Review",
			enabled: files.length > 1,
			run: () =>
				onSelectFile(files[Math.min(fileIndex + 1, files.length - 1)]?.key),
		},
		{
			key: "k",
			label: "Previous file",
			group: "Review",
			enabled: files.length > 1,
			run: () => onSelectFile(files[Math.max(fileIndex - 1, 0)]?.key),
		},
		{
			key: "t",
			label: "Open transcript",
			group: "Review",
			enabled: Boolean(bundle.data?.run),
			run: () => {
				const runId = bundle.data?.run?.runId;
				if (runId) go(href.run(project, runId));
			},
		},
	]);

	const run = bundle.data?.run ?? null;
	const usage = run?.usage ?? null;

	// On a phone the sheet leaves little room, and its own header already names
	// the task: while there are checks to read before approving, they get it.
	const checksFirst = embedded && !wideViewport && changedPlan !== null;

	const list =
		bundle.data?.change.state === "read" && files.length > 0 ? (
			<FileList
				files={files}
				active={activeFile?.key}
				onSelect={onSelectFile}
				comments={comments.data ?? []}
				wide={wide}
			/>
		) : null;

	return (
		// A container: the columns below follow this screen's width, which
		// inside the desk's panel is far less than the window's.
		<Page className="@container h-full">
			{/* Narrow, the heading scrolls away with the change: a phone has no
			room for it to stand still. The decision bar stands below what
			scrolls, over none of it. What scrolls takes the focus, so that a
			click in it gives it the keys that scroll, wherever it is mounted:
			the desk's panel around it takes them otherwise. On a short screen
			the desk lets all of this flow in its own panel instead
			(`shell.css`, "the review on a short screen"). The same at any height
			for a review with checks to read before it is approved: its bar is
			never pinned over them, however large the type or small the window. */}
			<div
				data-testid="review-scroll"
				className={
					wide
						? "contents"
						: `mfw-review-scroll mfw-focus flex min-h-0 flex-1 flex-col overflow-auto${
								changedPlan !== null ? " mfw-review-checks" : ""
							}`
				}
				{...(wide ? {} : SCROLLS)}
			>
				{checksFirst ? null : (
					<PageHeader
						back={
							embedded ? undefined : (
								<Button size="xs" variant="ghost" asChild>
									<AppLink to={href.board(project)}>
										<ArrowLeft aria-hidden />
										Board
										{position >= 0
											? ` (${position + 1} of ${queue.length})`
											: ""}
									</AppLink>
								</Button>
							)
						}
						title={
							<span className="flex flex-wrap items-baseline gap-2">
								<Mono value={taskId} />
								<ReviewTitle title={task.data?.title ?? ""} />
								{bundle.data?.reviewCause ? (
									<ReviewCauseChip cause={bundle.data.reviewCause} />
								) : null}
							</span>
						}
						meta={
							run ? (
								<>
									<span>attempt {run.attempt}</span>
									<span>
										<Said text={run.model} />
									</span>
									<Duration ms={run.durationMs} />
									<Cost usd={usage?.costUsd ?? null} />
									{usage?.inputTokens != null || usage?.outputTokens != null ? (
										<Tokens
											count={
												(usage.inputTokens ?? 0) + (usage.outputTokens ?? 0)
											}
										/>
									) : null}
									{shown ? (
										<AppLink
											to={href.repoCommit(project, shown)}
											className="mfw-num"
											title="Open the commit under review in the repo view"
										>
											{shown.slice(0, 8)} →{" "}
											{bundle.data?.target ? (
												<Said text={bundle.data.target} />
											) : (
												"integration"
											)}
										</AppLink>
									) : null}
								</>
							) : null
						}
						actions={
							<>
								{embedded ? null : (
									<Button size="sm" variant="ghost" asChild>
										<AppLink to={href.task(project, taskId)}>Task</AppLink>
									</Button>
								)}
								{run ? (
									<Button size="sm" variant="ghost" asChild>
										<AppLink to={href.run(project, run.runId)}>
											<ScrollText aria-hidden /> Transcript
										</AppLink>
									</Button>
								) : null}
								<Button
									size="sm"
									variant="outline"
									title="Previous task in the review queue ([)"
									aria-label="Previous task in the review queue"
									onClick={() => goToQueue(-1)}
								>
									[
								</Button>
								<Button
									size="sm"
									variant="outline"
									title="Next task in the review queue (])"
									aria-label="Next task in the review queue"
									onClick={() => goToQueue(1)}
								>
									]
								</Button>
							</>
						}
					/>
				)}

				{bundle.isLoading ? (
					<div className="p-3">
						<LoadingRows rows={10} />
					</div>
				) : bundle.error ? (
					<div className="p-3">
						<ErrorState
							title="Could not load the review bundle"
							error={bundle.error}
							onRetry={() => void bundle.refetch()}
						/>
					</div>
				) : !bundle.data || bundle.data.change.state === "none" ? (
					<Empty
						icon={FileDiff}
						title="Nothing to review here."
						description="No run of this task has work to review."
					/>
				) : (
					<div
						className={cn(
							"flex flex-col gap-3 p-3",
							wide ? "mfw-focus min-h-0 flex-1 overflow-auto" : "shrink-0 grow",
						)}
						{...(wide ? SCROLLS : {})}
					>
						{picked ? <PickNote offers={decision.approve === "on"} /> : null}
						{/* While another attempt is picked, the bar says why this one waits. */}
						{bundle.data.held && asks && pick === null ? (
							<HeldNote held={bundle.data.held} />
						) : null}
						{bundle.data.mergeJob?.blocked &&
						bundle.data.mergeJob.state !== "cancelled" ? (
							<LandingKeepsFailing blocked={bundle.data.mergeJob.blocked} />
						) : null}
						{/* Above the diff: on a phone the side panels are below it. */}
						{changedPlan ? (
							<ChangedChecks
								key={readKey}
								plan={changedPlan}
								read={!unread}
								onRead={setRead}
							/>
						) : null}
						<div
							data-testid="review-columns"
							className="flex flex-1 shrink-0 flex-col gap-3 @5xl:flex-row"
						>
							{wide ? list : null}

							<div
								data-testid="review-main"
								className="flex min-w-0 flex-1 flex-col gap-2"
							>
								{wide ? null : list}
								{bundle.data.change.state === "read" &&
								bundle.data.change.moved ? (
									<ChangeAlert title="This work moved after it was checked">
										<span style={{ color: "var(--mfw-fg-muted)" }}>
											{MOVED_SENTENCE}
										</span>
									</ChangeAlert>
								) : null}
								{asks && unshown.length > 0 ? (
									<div ref={owedRef}>
										<AcknowledgeUnshown
											files={unshown}
											checked={!unacknowledged}
											onChange={(on) => setAcknowledged(on ? owed : null)}
											onOpen={onSelectFile}
										/>
									</div>
								) : null}
								{bundle.data.change.state === "unreadable" ? (
									<UnreadableChange
										why={bundle.data.change.why}
										onRetry={() => void bundle.refetch()}
									/>
								) : activeFile?.unshown ? (
									<UnshownFile key={activeFile.key} file={activeFile} />
								) : activeFile?.paged && shown ? (
									<PagedDiff
										key={`${shown}:${activeFile.key}`}
										project={project}
										taskId={taskId}
										commit={shown}
										file={activeFile}
									/>
								) : activeFile ? (
									<DiffView
										key={activeFile.key}
										file={activeFile}
										comments={fileComments}
										unified={!wide}
										adding={addComment.isPending}
										onAdd={({ line, side, body }) =>
											addComment.mutate({
												project,
												taskId,
												file: activeFile.path,
												line,
												side,
												body,
											})
										}
										onResolve={(id, resolved) =>
											resolveComment.mutate({ project, id, resolved })
										}
										onRemove={(id) => removeComment.mutate({ project, id })}
									/>
								) : (
									<Empty
										title="This run changed nothing."
										description="Its commit has the same files as the one it started from."
										reason="none"
									/>
								)}
							</div>

							<Verdict
								project={project}
								taskId={taskId}
								acceptanceCriteria={bundle.data.acceptanceCriteria}
								checks={bundle.data.checks}
								checkPlan={plan}
								acceptance={bundle.data.acceptance}
								scope={bundle.data.scope}
								review={bundle.data.review}
								runId={run?.runId ?? null}
							/>
						</div>
					</div>
				)}
			</div>

			<DecisionBar
				decision={decision}
				unresolved={unresolved.length}
				total={(comments.data ?? []).length}
				approving={approve.isPending}
				disabled={!bundle.data || bundle.data.change.state === "none"}
				checks={
					changedPlan === null
						? null
						: changedPlan.since === "never"
							? "unaccepted"
							: "changed"
				}
				unread={unread}
				onApprove={approveShown}
				onReject={() => setRejectOpen(true)}
				{...(asks && unacknowledged ? { onShowOwed: showOwed } : {})}
			/>

			<RejectDialog
				open={rejectOpen}
				onOpenChange={setRejectOpen}
				project={project}
				taskId={taskId}
				pending={reject.isPending}
				cancelsMerge={decision.hint !== null}
				onSubmit={(reason) => reject.mutate({ project, id: taskId, reason })}
			/>
		</Page>
	);
}

/** One line of the file picker: an option holds only text. */
function pickerLabel(f: RouterOutputs["review"]["bundle"]["files"][number]) {
	const name =
		f.status === "renamed"
			? `“${showRaw(f.oldPath)}” → “${showRaw(f.path)}”`
			: `“${showRaw(f.path)}”`;
	const said = [
		statusWords(f),
		...(f.unshown ? ["cannot be shown"] : []),
		...(f.paged ? ["long, in parts"] : []),
	];
	return `${name} (${said.join(", ")})`;
}

export function FileList({
	files,
	active,
	onSelect,
	comments,
	wide,
}: {
	files: RouterOutputs["review"]["bundle"]["files"];
	active?: string;
	/** By key: two paths can be shown alike, and no two keys are. */
	onSelect: (key: string | undefined) => void;
	comments: RouterOutputs["review"]["comments"]["list"];
	wide: boolean;
}) {
	const countFor = (path: string) =>
		comments.filter((c) => c.file === path && !c.resolved).length;

	// Narrow: a picker. Its width is the column's: a select is otherwise as
	// wide as its longest option.
	if (!wide) {
		return (
			<label className="flex w-full min-w-0 items-center gap-2">
				<span style={{ color: "var(--mfw-fg-muted)" }}>File</span>
				<select
					dir="ltr"
					className="mfw-focus min-h-9 w-0 min-w-0 flex-1 border px-2"
					style={{
						background: "var(--mfw-bg-raised)",
						borderColor: "var(--mfw-border)",
						borderRadius: "var(--mfw-radius-sm)",
						color: "var(--mfw-fg)",
					}}
					value={active ?? ""}
					onChange={(e) => onSelect(e.target.value)}
				>
					{files.map((f) => (
						<option key={f.key} value={f.key}>
							{pickerLabel(f)}
						</option>
					))}
				</select>
			</label>
		);
	}

	return (
		<Panel
			title={`Files (${files.length})`}
			pad={false}
			className="w-64 shrink-0 self-start"
		>
			<ul className="max-h-150 overflow-auto">
				{files.map((f) => {
					const open = countFor(f.path);
					return (
						<li key={f.key}>
							<button
								type="button"
								data-file={f.key}
								onClick={() => onSelect(f.key)}
								className={cn(
									"mfw-focus flex w-full min-w-0 items-center gap-2 px-2 py-1 text-left",
								)}
								style={{
									background:
										f.key === active ? "var(--mfw-bg-hover)" : undefined,
									color:
										f.key === active ? "var(--mfw-fg)" : "var(--mfw-fg-muted)",
								}}
							>
								<span
									aria-hidden
									className="size-1.5 shrink-0 rounded-full"
									style={{
										background:
											f.status === "added"
												? "var(--mfw-ok)"
												: f.status === "deleted"
													? "var(--mfw-critical)"
													: "var(--mfw-warn)",
									}}
								/>
								{/* Left to right: a right-to-left box moves punctuation. */}
								<span className="flex min-w-0 flex-1 flex-col">
									<TipSpan
										className="mfw-num min-w-0 break-all whitespace-pre-wrap"
										tip={<FilePath file={f} />}
									>
										<FilePath file={f} />
									</TipSpan>
									{fileMarks(f).map((mark) => (
										<span key={mark} style={{ color: "var(--mfw-fg-faint)" }}>
											{mark}
										</span>
									))}
								</span>
								{f.unshown ? <Chip tone="warn">not shown</Chip> : null}
								{open > 0 ? <Chip tone="accent">{open}</Chip> : null}
							</button>
						</li>
					);
				})}
			</ul>
		</Panel>
	);
}

function Verdict({
	project,
	taskId,
	acceptanceCriteria,
	checks,
	checkPlan,
	acceptance,
	scope,
	review,
	runId,
}: {
	project: string;
	taskId: string;
	acceptanceCriteria: RouterOutputs["review"]["bundle"]["acceptanceCriteria"];
	checks: RouterOutputs["review"]["bundle"]["checks"];
	checkPlan: RouterOutputs["review"]["bundle"]["checkPlan"];
	acceptance: RouterOutputs["review"]["bundle"]["acceptance"];
	scope: RouterOutputs["review"]["bundle"]["scope"];
	review: RouterOutputs["review"]["bundle"]["review"];
	runId: string | null;
}) {
	const trpc = useTRPC();
	const steps = useQuery({
		...trpc.runs.steps.queryOptions({ project, runId: runId ?? "" }),
		enabled: Boolean(runId),
	});

	const report = useMemo(() => {
		const step = (steps.data ?? []).find((s) => s.step === "ingest_report");
		const value = (step?.result as { report?: unknown } | undefined)?.report;
		return value && typeof value === "object"
			? (value as Record<string, unknown>)
			: null;
	}, [steps.data]);

	return (
		<div
			data-testid="review-verdict"
			className="flex w-full shrink-0 flex-col gap-3 @5xl:w-80"
		>
			<Panel title="Acceptance">
				<ul className="flex flex-col gap-2">
					{(acceptanceCriteria.length > 0
						? acceptanceCriteria
						: acceptance?.criteria.length
							? acceptance.criteria.map((item) => item.criterion)
							: ["Deliver the task goal described on the task."]
					).map((criterion) => {
						const assessment = acceptance?.criteria.find(
							(item) => item.criterion === criterion,
						);
						// Met on the agent's word alone does not count as met.
						const claimed = assessment?.evidenceClass === "claimed";
						return (
							<li key={criterion} className="flex flex-col gap-0.5">
								<span className="flex items-start gap-1.5">
									{assessment?.verdict === "met" ? (
										<CircleCheck
											aria-label={claimed ? "met, claimed only" : "accepted"}
											className="mt-0.5 size-3.5 shrink-0"
											style={{
												color: claimed ? "var(--mfw-warn)" : "var(--mfw-ok)",
											}}
										/>
									) : (
										<CircleX
											aria-label={assessment?.verdict ?? "not assessed"}
											className="mt-0.5 size-3.5 shrink-0"
											style={{ color: "var(--mfw-warn)" }}
										/>
									)}
									<span className="min-w-0 flex-1">
										<Said text={criterion} />
									</span>
									{assessment?.evidenceClass ? (
										<Chip
											tone={EVIDENCE_TONE[assessment.evidenceClass]}
											title={EVIDENCE_HINT[assessment.evidenceClass]}
											className={claimed ? "line-through" : undefined}
										>
											{assessment.evidenceClass}
										</Chip>
									) : null}
								</span>
								{assessment?.evidence ? (
									<div
										className="pl-5"
										style={{ color: "var(--mfw-fg-muted)" }}
									>
										<Quoted text={assessment.evidence} />
									</div>
								) : null}
							</li>
						);
					})}
				</ul>
				<div className="mt-2">
					{acceptance ? (
						<Chip tone={acceptance.outcome === "accepted" ? "ok" : "warn"}>
							{acceptance.outcome}
						</Chip>
					) : (
						<p style={{ color: "var(--mfw-fg-faint)" }}>
							No assisted decision. Your approval is the acceptance decision.
						</p>
					)}
				</div>
			</Panel>

			{scope && scope.outside.length > 0 ? (
				<Panel title="Changed outside declared scope">
					<p style={{ color: "var(--mfw-fg-muted)" }}>
						Declared:{" "}
						<span className="mfw-num">
							{scope.owns.map((pattern, i) => (
								<Fragment key={pattern}>
									{i > 0 ? ", " : ""}
									<FileName shown={showName(pattern)} />
								</Fragment>
							))}
						</span>
					</p>
					<ul className="mt-1 flex flex-col gap-0.5">
						{scope.outside.map((path) => (
							<TipLi
								key={path}
								className="mfw-num min-w-0 truncate"
								tip={<FileName shown={path} />}
								clipped
								style={{ color: "var(--mfw-warn)" }}
							>
								<FileName shown={path} />
							</TipLi>
						))}
					</ul>
				</Panel>
			) : null}

			{checkPlan ? <LandingChecksPanel plan={checkPlan} /> : null}

			<Panel title="Verification checks">
				{checks.length === 0 ? (
					<p style={{ color: "var(--mfw-fg-faint)" }}>
						No verification checks ran. Approval is still required.
					</p>
				) : (
					<ul className="flex flex-col gap-1">
						{checks.map((c) => (
							<li key={c.name} className="flex min-w-0 flex-col">
								<span className="flex items-center gap-1.5">
									{c.ok ? (
										<CircleCheck
											aria-label="passed"
											className="size-3.5 shrink-0"
											style={{ color: "var(--mfw-ok)" }}
										/>
									) : (
										<CircleX
											aria-label="failed"
											className="size-3.5 shrink-0"
											style={{ color: "var(--mfw-critical)" }}
										/>
									)}
									<span className="mfw-num min-w-0 truncate">
										<Said text={c.name} />
									</span>
								</span>
								{c.detail ? (
									<pre
										className="mfw-num mt-0.5 max-h-40 overflow-auto p-1 whitespace-pre-wrap"
										style={{
											background: "var(--mfw-bg-inset)",
											borderRadius: "var(--mfw-radius-sm)",
											color: "var(--mfw-fg-muted)",
											fontSize: "var(--mfw-text-2xs)",
										}}
									>
										<Stored text={c.detail} />
									</pre>
								) : null}
							</li>
						))}
					</ul>
				)}
			</Panel>

			<Panel title="Acceptance detail">
				{acceptance ? (
					<div className="flex flex-col gap-1">
						<Field label="verdict">
							{review?.verdict ? (
								<VerdictChip verdict={review.verdict} round={review.round} />
							) : (
								<Chip tone={acceptance.outcome === "accepted" ? "ok" : "warn"}>
									{acceptance.outcome}
								</Chip>
							)}
							{review?.mode ? <Chip>{review.mode}</Chip> : null}
						</Field>
						{review ? (
							<Field label="reviewer">
								<span className="mfw-num">
									<Said text={review.reviewerModel ?? ""} />
								</span>
								<span style={{ color: "var(--mfw-fg-muted)" }}>
									{review.sameModel
										? " (same model as the implementer)"
										: review.implementerModel
											? ` (implementer: ${showRaw(review.implementerModel)})`
											: ""}
								</span>
							</Field>
						) : null}
						{acceptance.detail ? (
							<Quoted
								text={acceptance.detail}
								style={{ color: "var(--mfw-fg-muted)" }}
							/>
						) : null}
					</div>
				) : (
					<p style={{ color: "var(--mfw-fg-faint)" }}>
						No assisted acceptance decision was recorded for this run.
					</p>
				)}
			</Panel>

			<VerdictHistory project={project} taskId={taskId} />

			<Panel title="Agent report">
				{steps.isLoading ? (
					<LoadingRows rows={2} />
				) : steps.error ? (
					<ErrorState
						title="Could not load the agent report"
						error={steps.error}
						onRetry={() => void steps.refetch()}
					/>
				) : report ? (
					<ReportBody report={report} />
				) : (
					<p style={{ color: "var(--mfw-fg-faint)" }}>
						No agent report was provided.
					</p>
				)}
			</Panel>
		</div>
	);
}

type EvidenceClass = NonNullable<
	NonNullable<
		RouterOutputs["review"]["bundle"]["acceptance"]
	>["criteria"][number]["evidenceClass"]
>;

const EVIDENCE_TONE: Record<EvidenceClass, "ok" | "info" | "warn"> = {
	reproduced: "ok",
	"source-confirmed": "info",
	claimed: "warn",
};

const EVIDENCE_HINT: Record<EvidenceClass, string> = {
	reproduced: "A check result or command output shows it",
	"source-confirmed": "Visible in the diff",
	claimed: "Only the agent says so; not counted as met",
};

function ReportBody({ report }: { report: Record<string, unknown> }) {
	const summary = typeof report.summary === "string" ? report.summary : null;
	const notes = typeof report.notes === "string" ? report.notes : null;
	const rest = Object.entries(report).filter(
		([k]) => k !== "summary" && k !== "notes",
	);
	return (
		<div className="flex flex-col gap-1">
			{summary ? (
				<Quoted
					text={summary}
					style={{ lineHeight: "var(--mfw-leading-prose)" }}
				/>
			) : null}
			{notes ? (
				<Quoted text={notes} style={{ color: "var(--mfw-fg-muted)" }} />
			) : null}
			{rest.length > 0 ? (
				<pre
					className="mfw-num max-h-60 overflow-auto p-1 whitespace-pre-wrap"
					style={{
						background: "var(--mfw-bg-inset)",
						borderRadius: "var(--mfw-radius-sm)",
						color: "var(--mfw-fg-muted)",
						fontSize: "var(--mfw-text-2xs)",
					}}
				>
					<Stored text={JSON.stringify(Object.fromEntries(rest), null, 2)} />
				</pre>
			) : null}
		</div>
	);
}

function RejectDialog({
	open,
	onOpenChange,
	project,
	taskId,
	pending,
	cancelsMerge,
	onSubmit,
}: {
	cancelsMerge: boolean;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	project: string;
	taskId: string;
	pending: boolean;
	onSubmit: (reason: string) => void;
}) {
	const trpc = useTRPC();
	const [reason, setReason] = useState("");
	const debounced = useDebounced(reason, 400);
	const valid = reason.trim().length >= MIN_REASON;

	// Server-fetched so the preview is exactly the text the engine sends.
	const brief = useQuery({
		...trpc.review.repairBrief.queryOptions({
			project,
			taskId,
			reason: debounced.trim() || "…",
		}),
		enabled: open && debounced.trim().length >= MIN_REASON,
	});

	useEffect(() => {
		if (!open) setReason("");
	}, [open]);

	return (
		<Dialog open={open} onOpenChange={(next) => !pending && onOpenChange(next)}>
			<DialogContent className="mfw-v2 sm:max-w-150">
				<DialogHeader>
					<DialogTitle>Reject and send back for repair</DialogTitle>
					<DialogDescription asChild>
						<div style={{ color: "var(--mfw-fg-muted)" }}>
							The task returns to <strong>ready</strong> and the next attempt is
							told why. A reason is required, it is the only thing that makes
							the retry different from the last one.
							{cancelsMerge ? ` ${CANCELS_HINT}.` : null}
						</div>
					</DialogDescription>
				</DialogHeader>

				<div className="flex flex-col gap-1.5">
					<Textarea
						autoFocus
						rows={4}
						value={reason}
						placeholder="What is wrong, and what would make it right?"
						onChange={(e) => setReason(e.target.value)}
					/>
					<span
						style={{
							color: valid ? "var(--mfw-fg-faint)" : "var(--mfw-warn)",
							fontSize: "var(--mfw-text-xs)",
						}}
					>
						{valid
							? "This, plus every unresolved comment, becomes the repair brief."
							: `At least ${MIN_REASON} characters.`}
					</span>
				</div>

				<div className="flex flex-col gap-1">
					<span
						className="uppercase"
						style={{
							color: "var(--mfw-fg-faint)",
							fontSize: "var(--mfw-text-2xs)",
							letterSpacing: "0.06em",
						}}
					>
						What the agent will be told
					</span>
					{brief.error ? (
						<ErrorState
							title="Could not build the repair brief"
							error={brief.error}
							onRetry={() => void brief.refetch()}
						/>
					) : (
						<pre
							className="mfw-num max-h-60 overflow-auto p-2 whitespace-pre-wrap"
							style={{
								background: "var(--mfw-bg-inset)",
								borderRadius: "var(--mfw-radius-sm)",
								color: "var(--mfw-fg-muted)",
								fontSize: "var(--mfw-text-xs)",
							}}
						>
							<Said
								text={
									valid
										? (brief.data ?? "Building…")
										: "Write a reason to see the brief."
								}
							/>
						</pre>
					)}
				</div>

				<DialogFooter>
					<Button
						variant="ghost"
						disabled={pending}
						onClick={() => onOpenChange(false)}
					>
						Cancel
					</Button>
					<Button
						disabled={!valid || pending}
						onClick={() => onSubmit(reason.trim())}
					>
						{pending ? "Sending…" : "Reject & repair"}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

/** Debounce for the repair-brief preview (fires once per typing pause). */
function useDebounced<T>(value: T, ms: number): T {
	const [debounced, setDebounced] = useState(value);
	useEffect(() => {
		const timer = setTimeout(() => setDebounced(value), ms);
		return () => clearTimeout(timer);
	}, [value, ms]);
	return debounced;
}
