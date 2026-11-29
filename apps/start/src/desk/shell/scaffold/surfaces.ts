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
 * credentials, tokens, passkeys and sessions (settings); the open escalations
 * an agent raised (home: the rest of the old Home is deleted, R2.1 builds the
 * room); budgets, holds, hosts and RunPod spend
 * controls (capacity); a desk's environments and config (desk-settings);
 * approving or rejecting work (review, task, compare, decision, node);
 * stopping or steering an agent (run); and arming a trigger, which the desk's
 * notes send the owner to (triggers: nothing else can arm one in a browser).
 *
 * Every entry goes away in the slice that rebuilds that screen, together with
 * its scaffold entry. `noLegacy.test.ts` holds this list exactly.
 */
export const PRODUCTION_SCAFFOLDS = [
	"settings",
	"home",
	"capacity",
	"desk-settings",
	"run",
	"review",
	"compare",
	"decision",
	"node",
	"triggers",
] as const satisfies readonly ScaffoldSurface[];

/**
 * Screens that are rebuilt for READING but whose old page is still the only
 * place to edit or act (the task: edit, move, start until S3.3). They have a
 * scaffold, reachable at `/_scaffold/...` while scaffolds are on, but a desk
 * link to them opens the rebuilt screen. `noLegacy.test.ts` holds this list
 * exactly; the slice that rebuilds the editing deletes the entry together with
 * the scaffold.
 */
export const READ_REBUILT = [
	"task",
] as const satisfies readonly ScaffoldSurface[];

export function inProduction(kind: ScreenKind): boolean {
	return (PRODUCTION_SCAFFOLDS as readonly string[]).includes(kind);
}

export function hasScaffold(kind: ScreenKind): kind is ScaffoldSurface {
	return (SCAFFOLD_SURFACES as readonly string[]).includes(kind);
}

/** Whether a desk link to this screen opens its old page (a scaffold build only): it has one, and it is not already rebuilt for reading. */
export function linksToScaffold(kind: ScreenKind): boolean {
	return (
		hasScaffold(kind) && !(READ_REBUILT as readonly string[]).includes(kind)
	);
}
