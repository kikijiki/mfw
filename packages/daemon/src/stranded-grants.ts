/**
 * A secret grant that is for none of the projects at hand gives no run
 * anything. mfw never changes which project a grant belongs to, or a path it
 * names. It says which grant it is and which file to edit, proposes no edit
 * that hands the grant to a project, and gives no reason, which it cannot
 * know: only the owner says which project is to hold a secret.
 */
import type { WorkloadSecretGrant } from "./grant-file.ts";
import { boundTo, type ProjectBinding } from "./project-binding.ts";

/** The grants that are for none of `projects`: a grant needs the id and the path. */
export const strandedGrants = (
	grants: readonly WorkloadSecretGrant[],
	projects: readonly ProjectBinding[],
): WorkloadSecretGrant[] =>
	grants.filter((grant) => !projects.some((p) => boundTo(grant, p)));

/**
 * The stranded grants the desk of `desk` tells of: those with its id, and those
 * whose id no project has, which every desk tells since mfw cannot say whose
 * they were. One with this desk's id and no path has a note of its own, for
 * `mfw grants regrant` can add the path.
 */
export const strandedToTell = (
	desk: ProjectBinding,
	projects: readonly ProjectBinding[],
	grants: readonly WorkloadSecretGrant[],
): WorkloadSecretGrant[] =>
	strandedGrants(grants, projects).filter((grant) =>
		grant.projectId === desk.projectId
			? grant.root !== undefined
			: !projects.some((p) => p.projectId === grant.projectId),
	);

/**
 * `value` as it is written in a JSON file, in printable ASCII alone: it can be
 * pasted back unchanged, and nothing in it is unseen.
 */
export const jsonLiteral = (value: string): string =>
	JSON.stringify(value).replace(
		/[^\x20-\x7e]/g,
		(unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`,
	);
