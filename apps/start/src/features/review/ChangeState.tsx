import { FileWarning } from "lucide-react";
import type { ReactNode } from "react";

import { Button } from "~/components/ui/button";
import { Quoted } from "../../components/Raw";
import type { RouterOutputs } from "../../lib/trpc";

/**
 * What a review says when there is no change it can stand behind. Every
 * sentence is the host's own, chosen by a typed reason: a change that could not
 * be read must never look like a change with nothing in it.
 */

export type ReviewChange = RouterOutputs["review"]["bundle"]["change"];

type Unreadable = Extract<ReviewChange, { state: "unreadable" }>["why"];

const UNREADABLE_TITLE = "This change could not be read";

const UNREADABLE_WHY: Record<Unreadable, string> = {
	no_base: "The run never recorded the commit it started from.",
	not_imported:
		"The run’s work is not in this project’s repository: it was never imported, the import was refused, or it was discarded.",
	unreadable: "The repository did not give a complete answer.",
};

export const MOVED_SENTENCE =
	"This work is not the commit its checks passed on, so it cannot be approved as it is.";

/** Why approval is off for this change, or null when the change allows it. */
export function changeBlock(change: ReviewChange | undefined): string | null {
	if (!change || change.state === "none") return null;
	if (change.state === "unreadable") {
		return "Approve is off: the change could not be read.";
	}
	return change.moved ? MOVED_SENTENCE : null;
}

export function ChangeAlert({
	title,
	children,
}: {
	title: string;
	children: ReactNode;
}) {
	return (
		<div
			role="alert"
			data-testid="change-alert"
			className="flex min-w-0 items-start gap-2 border p-3"
			style={{
				borderColor: "var(--mfw-critical)",
				borderRadius: "var(--mfw-radius-sm)",
				background: "var(--mfw-bg-subtle)",
			}}
		>
			<FileWarning
				aria-hidden
				className="mt-0.5 size-4 shrink-0"
				style={{ color: "var(--mfw-critical)" }}
			/>
			<div className="flex min-w-0 flex-col gap-1">
				<strong style={{ color: "var(--mfw-fg)" }}>{title}</strong>
				{children}
			</div>
		</div>
	);
}

type Blocked = NonNullable<
	NonNullable<RouterOutputs["review"]["bundle"]["mergeJob"]>["blocked"]
>;

/** Over a refusal's words, and after them: git's, or mfw's own check's. */
const REFUSAL: Record<"git" | "check", { over: string; after: string }> = {
	git: {
		over: "What git said the last time:",
		after:
			"Clear what it names in the project folder: move, commit or remove your own files, or delete a leftover lock file once no git command is running.",
	},
	check: {
		over: "What mfw’s check said the last time:",
		after: "Do what it says in the project folder.",
	},
};

/** Landing the work keeps failing: the refusal's words, quoted, and the way
 *  out. */
export function LandingKeepsFailing({ blocked }: { blocked: Blocked }) {
	const muted = { color: "var(--mfw-fg-muted)" };
	return (
		<ChangeAlert title="Landing this keeps failing">
			{blocked.said === null || blocked.by === "error" ? (
				<span style={muted}>
					Each try has failed, and the server log says why. mfw keeps trying.
				</span>
			) : (
				<>
					<span style={muted}>{REFUSAL[blocked.by].over}</span>
					<Quoted text={blocked.said} className="mfw-num" />
					<span style={muted}>
						{REFUSAL[blocked.by].after} mfw tries again when the folder changes,
						and every 15 minutes.
					</span>
				</>
			)}
			<span style={muted}>
				To drop the work instead, move its task on the board.
			</span>
		</ChangeAlert>
	);
}

export function UnreadableChange({
	why,
	onRetry,
}: {
	why: Unreadable;
	onRetry?: () => void;
}) {
	return (
		<ChangeAlert title={UNREADABLE_TITLE}>
			<span style={{ color: "var(--mfw-fg-muted)" }}>
				{UNREADABLE_WHY[why]}
			</span>
			<span style={{ color: "var(--mfw-fg-muted)" }}>
				This is not an empty change: none of its files can be shown, and it
				cannot be approved.
			</span>
			{onRetry ? (
				<span>
					<Button size="xs" variant="outline" onClick={onRetry}>
						Read it again
					</Button>
				</span>
			) : null}
		</ChangeAlert>
	);
}
