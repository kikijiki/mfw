import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	ArrowLeft,
	CircleCheck,
	CircleX,
	FileDiff,
	ScrollText,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";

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
import { useKeyBindings } from "../../lib/keyboard";
import { useGo, useWideViewport } from "../../lib/nav";
import { shown } from "../../lib/shownData";
import { useToast } from "../../lib/toast";
import type { RouterOutputs } from "../../lib/trpc";
import { useTRPC } from "../../lib/trpc";
import { href } from "../../routes";
import { ChangedChecks, LandingChecksPanel } from "./CheckPlanPanel";
import { CANCELS_HINT, DecisionBar, decisionFor } from "./DecisionBar";
import { DiffView } from "./DiffView";
import { nextAfterDecision, reviewQueue, stepReview } from "./navigation";
import { ReviewTitle } from "./ReviewTitle";
import { VerdictChip, VerdictHistory } from "./VerdictHistory";

/**
 * REVIEW: diff, verification, acceptance verdict, agent report, cost and
 * comments on one screen. Rejection requires a reason and previews the repair
 * brief (`review.repairBrief`).
 */

const MIN_REASON = 10;

const REVIEW_CAUSE_LABEL = {
	checks_changed: "The checks changed: your approval is needed",
	critic_flagged: "Assisted review flagged concerns",
	critic_unavailable: "Assisted review could not decide",
	human_required: "Human review required by policy",
	scope_outside: "Changed files outside the task's owns",
	review_rounds_exhausted: "Review asked for fixes too many times",
	reviewer_not_independent: "No reviewer independent of the worker",
	reviewer_modified_checkout:
		"Reviewer edited the work; its verdict was discarded",
	spending_limit: "Review not run: spending limit",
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
	/** The hash of the checks whose end has been on this screen. */
	const [seenChecks, setSeenChecks] = useState<string | null>(null);

	// What can still be decided: nothing once the work is landing or has
	// landed; while an approval waits, only taking it back.
	const decision = decisionFor(
		task.data?.status,
		bundle.data?.mergeJob ?? null,
	);

	const files = useMemo(() => bundle.data?.files ?? [], [bundle.data]);
	const activeFile =
		files.find((f) => f.path === selectedFile) ?? files[0] ?? null;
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
				// What can still be decided, without waiting for the live channel.
				void refreshDecision();
			},
		}),
	);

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

	// Shown only while there is still something to decide about it.
	const plan = bundle.data?.checkPlan;
	const changedPlan = decision.approve === "on" && plan?.changed ? plan : null;
	const unread = changedPlan !== null && seenChecks !== changedPlan.hash;

	const fileIndex = files.findIndex((f) => f.path === activeFile?.path);

	useKeyBindings([
		{
			key: "a",
			label: "Approve & merge",
			group: "Review",
			enabled:
				decision.approve === "on" &&
				!approve.isPending &&
				!rejectOpen &&
				!unread,
			run: () => approveShown(),
		},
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
				onSelectFile(files[Math.min(fileIndex + 1, files.length - 1)]?.path),
		},
		{
			key: "k",
			label: "Previous file",
			group: "Review",
			enabled: files.length > 1,
			run: () => onSelectFile(files[Math.max(fileIndex - 1, 0)]?.path),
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

	/** Approving names the checks on screen: moved since, and it is refused. */
	const approveShown = () => {
		const checksHash = bundle.data?.checkPlan?.hash;
		approve.mutate({
			project,
			id: taskId,
			...(checksHash ? { checksHash } : {}),
		});
	};

	const run = bundle.data?.run ?? null;
	const usage = run?.usage ?? null;

	// On a phone the sheet leaves little room, and its own header already names
	// the task: while there are checks to read before approving, they get it.
	const checksFirst = embedded && !wideViewport && changedPlan !== null;

	return (
		<Page className="h-full">
			{checksFirst ? null : (
				<PageHeader
					back={
						embedded ? undefined : (
							<Button size="xs" variant="ghost" asChild>
								<AppLink to={href.board(project)}>
									<ArrowLeft aria-hidden />
									Board
									{position >= 0 ? ` (${position + 1} of ${queue.length})` : ""}
								</AppLink>
							</Button>
						)
					}
					title={
						<span className="flex flex-wrap items-baseline gap-2">
							<Mono value={taskId} />
							<ReviewTitle title={task.data?.title ?? ""} />
							{bundle.data?.reviewCause ? (
								<Chip tone="warn">
									{REVIEW_CAUSE_LABEL[bundle.data.reviewCause]}
								</Chip>
							) : null}
						</span>
					}
					meta={
						run ? (
							<>
								<span>attempt {run.attempt}</span>
								<span>{run.model}</span>
								<Duration ms={run.durationMs} />
								<Cost usd={usage?.costUsd ?? null} />
								{usage?.inputTokens != null || usage?.outputTokens != null ? (
									<Tokens
										count={(usage.inputTokens ?? 0) + (usage.outputTokens ?? 0)}
									/>
								) : null}
								{bundle.data?.branch ? (
									<AppLink
										to={href.repoBranch(project, bundle.data.branch)}
										className="mfw-num"
										title="Open this branch in the repo view"
									>
										{shown(bundle.data.branch)}
										{bundle.data.target
											? ` → ${shown(bundle.data.target)}`
											: ""}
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
			) : !bundle.data?.branch ? (
				<Empty
					icon={FileDiff}
					title="Nothing to review here."
					description="No changes are available for this task."
				/>
			) : (
				<div className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto p-3">
					{/* Above the diff: on a phone the side panels are below it. */}
					{changedPlan ? (
						<ChangedChecks
							plan={changedPlan}
							onSeen={() => setSeenChecks(changedPlan.hash)}
						/>
					) : null}
					<div className="flex flex-1 shrink-0 flex-col gap-3 lg:flex-row">
						<FileList
							files={files}
							active={activeFile?.path}
							onSelect={onSelectFile}
							comments={comments.data ?? []}
							wide={wide}
						/>

						<div className="min-w-0 flex-1">
							{activeFile ? (
								<DiffView
									key={activeFile.path}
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
								<Empty title="No files changed." reason="none" />
							)}
							{bundle.data.truncated ? (
								<p className="mt-2" style={{ color: "var(--mfw-warn)" }}>
									This diff was truncated: the branch touches more files than
									the review bundle carries. Inspect the branch directly before
									approving.
								</p>
							) : null}
						</div>

						<Verdict
							project={project}
							taskId={taskId}
							acceptanceCriteria={bundle.data.acceptanceCriteria}
							checks={bundle.data.checks}
							checkPlan={bundle.data.checkPlan ?? null}
							acceptance={bundle.data.acceptance}
							scope={bundle.data.scope}
							review={bundle.data.review}
							runId={run?.runId ?? null}
						/>
					</div>
				</div>
			)}

			<DecisionBar
				decision={decision}
				unresolved={unresolved.length}
				total={(comments.data ?? []).length}
				approving={approve.isPending}
				disabled={!bundle.data?.branch}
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

function FileList({
	files,
	active,
	onSelect,
	comments,
	wide,
}: {
	files: RouterOutputs["review"]["bundle"]["files"];
	active?: string;
	onSelect: (path: string | undefined) => void;
	comments: RouterOutputs["review"]["comments"]["list"];
	wide: boolean;
}) {
	const countFor = (path: string) =>
		comments.filter((c) => c.file === path && !c.resolved).length;

	// Phone: collapse long file lists.
	if (!wide) {
		return (
			<label className="flex items-center gap-2">
				<span style={{ color: "var(--mfw-fg-muted)" }}>File</span>
				<select
					className="mfw-focus min-h-9 min-w-0 flex-1 border px-2"
					style={{
						background: "var(--mfw-bg-raised)",
						borderColor: "var(--mfw-border)",
						borderRadius: "var(--mfw-radius-sm)",
						color: "var(--mfw-fg)",
					}}
					value={encodeURIComponent(active ?? "")}
					onChange={(e) => onSelect(decodeURIComponent(e.target.value))}
				>
					{files.map((f) => (
						<option key={f.path} value={encodeURIComponent(f.path)}>
							{shown(f.path)} ({f.status})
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
						<li key={f.path}>
							<button
								type="button"
								onClick={() => onSelect(f.path)}
								className={cn(
									"mfw-focus flex w-full min-w-0 items-center gap-2 px-2 py-1 text-left",
								)}
								style={{
									background:
										f.path === active ? "var(--mfw-bg-hover)" : undefined,
									color:
										f.path === active ? "var(--mfw-fg)" : "var(--mfw-fg-muted)",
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
								<TipSpan
									className="mfw-num min-w-0 flex-1 truncate"
									tip={shown(`${f.path} (${f.status})`)}
									clipped
									dir="rtl"
								>
									{shown(f.path)}
								</TipSpan>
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
		<div className="flex w-full shrink-0 flex-col gap-3 lg:w-80">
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
									<span className="min-w-0 flex-1">{criterion}</span>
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
									<span
										className="pl-5"
										style={{ color: "var(--mfw-fg-muted)" }}
									>
										{assessment.evidence}
									</span>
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
						<span className="mfw-num">{shown(scope.owns.join(", "))}</span>
					</p>
					<ul className="mt-1 flex flex-col gap-0.5">
						{scope.outside.map((path) => (
							<TipLi
								key={path}
								className="mfw-num min-w-0 truncate"
								tip={shown(path)}
								clipped
								style={{ color: "var(--mfw-warn)" }}
							>
								{shown(path)}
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
										{shown(c.name)}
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
										{c.detail}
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
								<span className="mfw-num">{review.reviewerModel}</span>
								<span style={{ color: "var(--mfw-fg-muted)" }}>
									{review.sameModel
										? " (same model as the implementer)"
										: review.implementerModel
											? ` (implementer: ${review.implementerModel})`
											: ""}
								</span>
							</Field>
						) : null}
						{acceptance.detail ? (
							<p
								className="whitespace-pre-wrap"
								style={{ color: "var(--mfw-fg-muted)" }}
							>
								{acceptance.detail}
							</p>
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
				<p style={{ lineHeight: "var(--mfw-leading-prose)" }}>{summary}</p>
			) : null}
			{notes ? (
				<p
					className="whitespace-pre-wrap"
					style={{ color: "var(--mfw-fg-muted)" }}
				>
					{notes}
				</p>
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
					{JSON.stringify(Object.fromEntries(rest), null, 2)}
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
							{valid
								? (brief.data ?? "Building…")
								: "Write a reason to see the brief."}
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
