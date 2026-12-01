import { Chip } from "../../components/Page";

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
	change_not_whole:
		"No automatic review of the whole change: it is too large or not all text, or what delivers a criterion is more than one reviewer call holds. It is yours to judge",
	spending_limit: "Review not run: spending limit",
} as const;

/**
 * Why the change waits for a person. It may be a whole sentence or two, so it
 * wraps: on a phone a one-line chip cut off what the owner is to do.
 */
export function ReviewCauseChip({
	cause,
}: {
	cause: keyof typeof REVIEW_CAUSE_LABEL;
}) {
	return (
		<Chip
			tone="warn"
			className="h-auto min-w-0 shrink py-0.5 text-left whitespace-normal"
		>
			{REVIEW_CAUSE_LABEL[cause]}
		</Chip>
	);
}
