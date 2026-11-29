import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import type {
	CredentialStore,
	WorkloadSecretGrantStore,
} from "./credentials.ts";
import { readProjectIdentity } from "./resources/identity.ts";

/**
 * What a machine-level record that grants something to a project, or says the
 * project owns something, is filed under: trigger arming, a token's project
 * scope, a hold on one project, a workload secret grant, the resource ledger's
 * leases and pools, a RunPod lease and its Pod's ownership. Never the display
 * name, which loading may rewrite and another project may take later.
 *
 * The id alone is not enough: it is read from `.mfw/state/project.json` inside
 * the repository, so a copied folder, or a repository that ships that file,
 * claims the same id. A binding is therefore the id AND the repository's
 * canonical path, and an id is attached at one path only
 * ({@link ProjectIdentityTakenError}). A project that is moved or copied starts
 * with nothing.
 */
export interface ProjectBinding {
	projectId: string;
	/** The repository root with every symbolic link resolved ({@link canonicalRoot}). */
	root: string;
}

const REF = /^[0-9a-f]{64}$/;

/** The one spelling of a repository path. A path that is not there keeps its own. */
export function canonicalRoot(root: string): string {
	const absolute = resolve(root);
	try {
		return realpathSync(absolute);
	} catch {
		return absolute;
	}
}

export const projectBinding = (
	projectId: string,
	root: string,
): ProjectBinding => ({ projectId, root: canonicalRoot(root) });

/** Fixed-length hex: unambiguous as a file name or a key, and no two bindings share one. */
export function projectRef(binding: ProjectBinding): string {
	return createHash("sha256")
		.update(
			JSON.stringify([
				"mfw-project:1",
				binding.projectId,
				canonicalRoot(binding.root),
			]),
		)
		.digest("hex");
}

export const isProjectRef = (value: string): boolean => REF.test(value);

/**
 * Whether a stored record that states an owner is `binding`'s. The record's
 * path is compared as written, never resolved: resolving it would let a link
 * repointed later carry the record to another repository. A record with no
 * path is nobody's.
 */
export const boundTo = (
	record: { projectId: string; root?: string },
	binding: ProjectBinding,
): boolean =>
	record.projectId === binding.projectId && record.root === binding.root;

/** Attaching refused: the host knows this id at another path. */
export class ProjectIdentityTakenError extends Error {
	/** Whether the other folder states the id too, from before bindings. */
	readonly shared: boolean = false;

	constructor(
		readonly knownRoot: string,
		message = `This repository carries the identity of a project this machine already knows at ${knownRoot}, and mfw cannot tell which folder is that project, so this repository's identity and database were left as they are. A copied or moved repository doesn't inherit what was granted to the other. If this one is a copy: delete .mfw/state/project.json in it and attach it again; it gets an identity of its own, and a database that came with it is set aside, not deleted. If this one is the project (you used it with another mfw home, or moved it here): stop the server and run mfw adopt-database with this repository's path; it shows what it would take, asks first, and gives this repository an identity of its own. Either way, give secret grants, trigger arming and tokens again.`,
	) {
		super(message);
		this.name = "ProjectIdentityTakenError";
	}
}

/**
 * Attaching refused after an upgrade: this folder and another state one id,
 * and what the earlier version kept does not say which is the project.
 */
export class ProjectIdentitySharedError extends ProjectIdentityTakenError {
	override readonly shared = true;

	constructor(otherRoot: string) {
		super(
			otherRoot,
			`This folder and ${otherRoot} carry the identity of one project. An earlier version of mfw did not keep two such folders apart, and nothing it kept says which is the original, so this one was not attached and the identity and database of both were left as they are. In the folder that is the copy, never in the original, delete .mfw/state/project.json, then restart the server. The original keeps its identity, history and records. The copy gets an identity of its own, and a database that came with it is set aside, not deleted.`,
		);
	}
}

/**
 * The workload secret resolver of one attached project. A run names its owner
 * by `projectRef`; one recorded for any other (a copied database, a run from
 * before) resolves nothing, and a grant must state this id and this path.
 */
export function workloadSecretResolver(
	grants: WorkloadSecretGrantStore,
	credentials: Pick<CredentialStore, "getVersioned" | "getSecretVersioned">,
	binding: ProjectBinding,
) {
	const ref = projectRef(binding);
	return async (selection: {
		projectId: string;
		taskId: string | null;
		grantIds: readonly string[];
	}) => {
		if (selection.projectId !== ref)
			throw new Error(
				"this run was recorded for another project or repository path: its secret grants are not used",
			);
		return grants.resolveBound(
			{ ...binding, taskId: selection.taskId, grantIds: selection.grantIds },
			credentials,
		);
	};
}

/**
 * The binding of the repository at `root` as it stands on disk, or null when it
 * has no identity yet (the server never attached it) or it cannot be read.
 * Creates nothing.
 */
export async function readProjectBinding(
	root: string,
): Promise<ProjectBinding | null> {
	try {
		const identity = await readProjectIdentity(join(root, ".mfw"));
		return identity ? projectBinding(identity.id, root) : null;
	} catch {
		return null;
	}
}
