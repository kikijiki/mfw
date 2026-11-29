import { CODEX_LOGIN_HOLDERS } from "@mfw/core/events";
import { quoteData } from "@mfw/daemon/lead/quote-data";
import { lastTried, waitedFor } from "@mfw/daemon/lead/run-phase";
import { ChevronDown, ChevronRight } from "lucide-react";
import { TipSpan } from "~/components/ui/tooltip";
import { ErrorState } from "../../components/ErrorState";

/** The longest a step's record is drawn. */
const RECORD_MAX = 600;

/**
 * Why a step waits, in the page's own words: only the kind of holder is read
 * from the record, and only one the app knows.
 */
function waitWords(result: unknown): string {
	const recorded = (result as { holder?: unknown } | null)?.holder;
	const holder = CODEX_LOGIN_HOLDERS.find((h) => h === recorded);
	return holder
		? `The review waits for the Codex login: ${lastTried(holder)}. It runs once ${waitedFor(holder, "the login is free")}.`
		: "A completion step is waiting.";
}

/**
 * A step's error or result. Both can hold what an agent or a repository wrote,
 * so each is cleaned and drawn as a quotation.
 */
function recordOf(step: { error: string | null; result: unknown }): string {
	const raw = step.error ?? JSON.stringify(step.result ?? {});
	return quoteData(raw, RECORD_MAX) || "nothing to show";
}

/** The finalize journal: what the daemon did after the agent stopped. */
export function RunJournal({
	open,
	onToggle,
	steps,
	error,
	onRetry,
}: {
	open: boolean;
	onToggle: () => void;
	steps: {
		step: string;
		status: string;
		error: string | null;
		result: unknown;
	}[];
	error: unknown;
	onRetry: () => void;
}) {
	if (error) {
		return (
			<div className="p-3">
				<ErrorState
					title="Could not load completion steps"
					error={error}
					onRetry={onRetry}
				/>
			</div>
		);
	}
	if (steps.length === 0) return null;
	const failed = steps.filter((s) => s.status === "failed").length;
	const waiting = steps.find((s) => s.status === "waiting");
	return (
		<div
			className="border-b px-3 py-1"
			style={{ borderColor: "var(--mfw-border)" }}
		>
			<button
				type="button"
				aria-expanded={open}
				onClick={onToggle}
				className="mfw-focus flex items-center gap-1.5"
				style={{
					color: "var(--mfw-fg-muted)",
					fontSize: "var(--mfw-text-xs)",
				}}
			>
				{open ? (
					<ChevronDown aria-hidden className="size-3" />
				) : (
					<ChevronRight aria-hidden className="size-3" />
				)}
				Completion: {steps.length} step
				{steps.length === 1 ? "" : "s"}
				{failed > 0 ? `, ${failed} failed` : ""}
			</button>
			{waiting ? (
				<p
					role="status"
					style={{
						color: "var(--mfw-fg-muted)",
						fontSize: "var(--mfw-text-xs)",
					}}
				>
					{waitWords(waiting.result)}
				</p>
			) : null}
			{open ? (
				<ul className="mt-1 flex flex-col gap-0.5 pb-1">
					{steps
						.map((s) => ({ ...s, record: recordOf(s) }))
						.map((s) => (
							<li key={s.step} className="flex min-w-0 items-baseline gap-2">
								<span
									className="mfw-num w-32 shrink-0"
									style={{
										color:
											s.status === "failed"
												? "var(--mfw-critical)"
												: s.status === "done"
													? "var(--mfw-ok)"
													: "var(--mfw-fg-muted)",
									}}
								>
									{s.step}
								</span>
								<TipSpan
									className="min-w-0 flex-1 truncate"
									style={{
										color: "var(--mfw-fg-muted)",
										fontSize: "var(--mfw-text-xs)",
									}}
									tip={`Recorded: \u201C${s.record}\u201D`}
								>
									<q>{s.record}</q>
								</TipSpan>
							</li>
						))}
				</ul>
			) : null}
		</div>
	);
}
