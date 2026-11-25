/**
 * The surfaces that still have a scaffold: the screens whose old page can be
 * shown, temporarily, inside the lead's screen at `/_scaffold/<path>`.
 *
 * This list is the registry. `bodies.tsx` must have a body for each (its type
 * says so), `noLegacy.test.ts` holds the same list as `SCAFFOLDS`, and the
 * slice that rebuilds a screen deletes its entry here, its body there and its
 * legacy view files in the same commit.
 *
 * It imports nothing from the legacy directories, so the shell can ask
 * "does this screen have a scaffold?" without loading any old page.
 */

import type { ScreenKind } from "../screen";

export const SCAFFOLD_SURFACES = [
	"home",
	"capacity",
	"settings",
	"plan",
	"board",
	"timeline",
	"task",
	"run",
	"review",
	"compare",
	"decision",
	"notebook",
	"node",
	"docs",
	"repo",
	"triggers",
	"desk-settings",
] as const satisfies readonly ScreenKind[];

export type ScaffoldSurface = (typeof SCAFFOLD_SURFACES)[number];

/**
 * The screens whose old page is shown in the lead's screen EVEN IN A
 * PRODUCTION BUILD, at their plain URL (no `/_scaffold`, no flag). These are
 * the places an owner-critical action lives that has no rebuilt home yet:
 * credentials, tokens, passkeys and sessions (settings); needs, environment
 * approvals and questions (home); budgets, holds, hosts and RunPod spend
 * controls (capacity); a desk's environments and config (desk-settings);
 * approving or rejecting work (review, task, compare, decision, node); and
 * stopping or steering an agent (run).
 *
 * Every entry goes away in the slice that rebuilds that screen, together with
 * its scaffold entry. `noLegacy.test.ts` holds this list exactly.
 */
export const PRODUCTION_SCAFFOLDS = [
	"settings",
	"home",
	"capacity",
	"desk-settings",
	"task",
	"run",
	"review",
	"compare",
	"decision",
	"node",
] as const satisfies readonly ScaffoldSurface[];

export function inProduction(kind: ScreenKind): boolean {
	return (PRODUCTION_SCAFFOLDS as readonly string[]).includes(kind);
}

export function hasScaffold(kind: ScreenKind): kind is ScaffoldSurface {
	return (SCAFFOLD_SURFACES as readonly string[]).includes(kind);
}
