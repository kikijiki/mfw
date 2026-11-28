/** Whether the daemon refused an owner's start because a spending limit is reached (`OverBudgetError`). */
export function isOverBudget(error: unknown): boolean {
	return (
		(error as { data?: { domainError?: unknown } | null } | null | undefined)
			?.data?.domainError === "OverBudgetError"
	);
}
