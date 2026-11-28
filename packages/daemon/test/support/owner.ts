import {
	actorOf,
	type OwnerActor,
	requireOwner,
} from "../../src/auth/actor.ts";
import type { BudgetService } from "../../src/budgets.ts";

/** The owner, for tests that call a service the way a signed-in session would. */
export const OWNER: OwnerActor = requireOwner(
	actorOf({ kind: "internal", id: "internal" }),
);

type AsOwner<F> = F extends (input: infer I) => infer R
	? (input: Omit<I, "by">) => R
	: never;

export type OwnerBudgets = BudgetService & {
	resolvePause: AsOwner<BudgetService["resolvePause"]>;
	set: AsOwner<BudgetService["set"]>;
};

/** The budget service as the owner's session drives it. */
export function ownerBudgets(service: BudgetService): OwnerBudgets {
	const resolvePause = service.resolvePause.bind(service);
	const set = service.set.bind(service);
	return Object.assign(service, {
		resolvePause: (input: Parameters<typeof resolvePause>[0]) =>
			resolvePause({ ...input, by: OWNER }),
		set: (input: Parameters<typeof set>[0]) => set({ ...input, by: OWNER }),
	}) as OwnerBudgets;
}
