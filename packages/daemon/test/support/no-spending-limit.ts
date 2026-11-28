import type { SpendingGate } from "../../src/spend-gate.ts";

/** A spending gate with no budget configured, for tests of other things. Production wires `BudgetService`. */
export const noSpendingLimit = (): SpendingGate => ({
	admit: async () => [],
});
