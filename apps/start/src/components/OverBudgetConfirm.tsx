import { isOverBudget } from "../lib/over-budget";
import { ConfirmDialog } from "./ConfirmDialog";

/**
 * The owner's own start on a reached spending limit. The daemon refuses it
 * with `OverBudgetError` and writes nothing; this asks, and the same start is
 * sent again with `overBudget`. Used by every button that starts a run; its
 * mutation carries `meta: { asksOverBudget: true }`, so the refusal raises no
 * error toast.
 */

const OVER_BUDGET_QUESTION = "This budget is over its limit. Run anyway?";

/** What the confirm reads of the mutation that was refused. */
export interface AskingStart<V extends object> {
	error: unknown;
	variables: V | undefined;
	isPending: boolean;
	mutate: (variables: V & { overBudget: true }) => void;
	reset: () => void;
}

/**
 * A refusal that came back as a result, not an error (`clarify.answer` keeps
 * the answers and says the re-plan was refused), asked about the same way.
 */
export function askedByResult<V extends object>(
	refused: boolean,
	start: Omit<AskingStart<V>, "error">,
): AskingStart<V> {
	return {
		...start,
		error: refused ? { data: { domainError: "OverBudgetError" } } : null,
	};
}

/** The refused start's own input, confirmed. Null when there is nothing to ask. */
function confirmedStart<V extends object>(
	error: unknown,
	variables: V | undefined,
): (V & { overBudget: true }) | null {
	return isOverBudget(error) && variables
		? { ...variables, overBudget: true as const }
		: null;
}

export function OverBudgetConfirm<V extends object>({
	start,
}: {
	start: AskingStart<V>;
}) {
	const again = confirmedStart(start.error, start.variables);
	return (
		<ConfirmDialog
			open={again !== null}
			onOpenChange={(open) => {
				if (!open) start.reset();
			}}
			title={OVER_BUDGET_QUESTION}
			description="Nothing was started. mfw starts nothing on this limit by itself; this run starts only if you say so. It still asks if it reaches its own cap."
			confirmLabel="Run anyway"
			pending={start.isPending}
			onConfirm={() => {
				if (again) start.mutate(again);
			}}
		/>
	);
}
