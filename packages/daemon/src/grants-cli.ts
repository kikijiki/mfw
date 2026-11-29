import { existsSync } from "node:fs";
import { join } from "node:path";
import { loadConfig, normalizeRoot } from "./config.ts";
import {
	type WorkloadSecretGrant,
	WorkloadSecretGrantStore,
} from "./credentials.ts";
import { grantProblemSentence } from "./grant-file.ts";
import {
	canonicalRoot,
	type ProjectBinding,
	readProjectBinding,
} from "./project-binding.ts";
import { openResourceStore } from "./resources/store.ts";
import { jsonLiteral, strandedGrants } from "./stranded-grants.ts";
import { shown } from "./terminal-text.ts";

/**
 * `mfw grants regrant`: write the repository path into secret grants that were
 * made for a project's identity alone. It is a grant of secrets, so it is the
 * owner's: every grant and the path it would get are shown first, and nothing
 * is written without a typed yes at a terminal. It never changes which project
 * a grant belongs to, or a path a grant names: for a grant that no project has,
 * it says which it is and how the owner edits it (`stranded-grants.ts`).
 */
interface GrantsCliDeps {
	home: string;
	env: Record<string, string | undefined>;
	out: (line: string) => void;
	err: (line: string) => void;
	/** One line typed at a terminal, or null when there is no terminal. */
	ask: (question: string) => Promise<string | null>;
}

const GRANTS_USAGE =
	"usage: mfw grants regrant   (write each project's repository path into the secret grants that name its identity only; shows them and asks first)";

type Attached = ProjectBinding & { name: string };

/**
 * `attached`: the configured projects whose repository can be read now and that
 * the host's own ledger knows under that id at that path. `roots`, by identity,
 * is the path this machine can vouch for; an identity at two paths has none.
 */
async function knownProjects(home: string): Promise<{
	roots: Map<string, string | null>;
	attached: Attached[];
}> {
	const roots = new Map<string, string | null>();
	const attached: Attached[] = [];
	if (!existsSync(join(home, "host", "host.db"))) return { roots, attached };
	const store = await openResourceStore(home, {
		processBootId: "grants-cli",
		kernelBootId: null,
	});
	try {
		const hosted = new Map((await store.projects()).map((p) => [p.id, p.root]));
		for (const project of (await loadConfig(home)).projects) {
			const configured = normalizeRoot(project.root);
			const binding = await readProjectBinding(configured);
			if (!binding) continue;
			const known = hosted.get(binding.projectId);
			if (
				known === undefined ||
				(known !== binding.root && canonicalRoot(known) !== binding.root)
			)
				continue;
			if (!attached.some((p) => p.root === binding.root))
				attached.push({ ...binding, name: project.name });
			const prior = roots.get(binding.projectId);
			roots.set(
				binding.projectId,
				prior === undefined || prior === binding.root ? binding.root : null,
			);
		}
	} finally {
		store.close();
	}
	return { roots, attached };
}

/** What a grant gives, and to which of its project's tasks. */
const whatItGives = ({ environment, source, taskIds }: WorkloadSecretGrant) => [
	`    gives      ${environment}, from the ${source.kind} ${shown(source.id)}`,
	`    to tasks   ${taskIds === null ? "any task that selects it" : taskIds.map(shown).join(", ")}`,
];

/**
 * The grants no listed project has, and the owner's way to give one to a
 * project. Nothing here changes such a grant, or says which project it is for.
 */
function tellStranded(
	stranded: readonly WorkloadSecretGrant[],
	attached: readonly Attached[],
	file: string,
	out: (line: string) => void,
): void {
	if (stranded.length === 0) return;
	for (const grant of stranded) {
		out(
			`${shown(grant.id)} is for none of the projects listed below: none of them gets ${grant.environment} from it, and a run of one that selects it fails to start.`,
		);
		for (const line of whatItGives(grant)) out(line);
		out(`    "projectId"  ${jsonLiteral(grant.projectId)}`);
		out(
			`    "root"       ${grant.root === undefined ? "none" : jsonLiteral(grant.root)}`,
		);
	}
	out(
		"A grant works only for a project with both the id and the path it names. If the project one names is missing from the list below only for now, change nothing. mfw does not change which project a grant belongs to.",
	);
	out(
		`To give one of these to a project, edit ${jsonLiteral(file)} yourself: under "grants", in that grant's entry, set "projectId" and "root" to the two values listed for that project, adding "root" where the entry has none. Give a secret only to the project you mean to hold it, never to a copy of it.`,
	);
	out(
		"The projects the server has attached, of those configured and readable now:",
	);
	for (const project of attached) {
		out(`  ${shown(project.name)}`);
		out(
			`    "projectId": ${jsonLiteral(project.projectId)}, "root": ${jsonLiteral(project.root)}`,
		);
	}
	if (attached.length === 0) out("  (none)");
}

export async function runGrantsCommand(
	args: readonly string[],
	d: GrantsCliDeps,
): Promise<number> {
	if (args[0] === "--help" || args[0] === "-h") {
		d.out(GRANTS_USAGE);
		return 0;
	}
	if (args.length !== 1 || args[0] !== "regrant") {
		d.err(GRANTS_USAGE);
		return 2;
	}
	if (d.env.MFW_RUN_ID) {
		d.err(
			"mfw grants: only the owner gives secrets; this was started by a run.",
		);
		return 1;
	}
	const store = WorkloadSecretGrantStore.at(d.home);
	const problem = await store.problem();
	if (problem) {
		d.err(
			`mfw grants: ${grantProblemSentence(problem)} Fix ${shown(store.filePath)} first; nothing was written.`,
		);
		return 1;
	}
	const { roots, attached } = await knownProjects(d.home);
	const plan: { grant: WorkloadSecretGrant; root: string }[] = [];
	const grants = await store.list();
	for (const grant of grants) {
		if (grant.root !== undefined) continue;
		const root = roots.get(grant.projectId);
		if (root) plan.push({ grant, root });
	}
	tellStranded(
		strandedGrants(grants, attached).filter(
			(grant) => !plan.some((p) => p.grant.id === grant.id),
		),
		attached,
		store.filePath,
		d.out,
	);
	if (plan.length === 0) {
		d.out("mfw grants: no grant needs a repository path that can be given.");
		return 0;
	}
	d.out("These grants would be given to these repositories:");
	for (const { grant, root } of plan) {
		d.out(`  grant        ${shown(grant.id)}`);
		for (const line of whatItGives(grant)) d.out(line);
		d.out(`    repository ${shown(root)}`);
	}
	const answer = await d.ask(
		`Type yes to write these ${plan.length} repository path(s): `,
	);
	if (answer === null) {
		d.err("mfw grants: run this at a terminal; nothing was written.");
		return 1;
	}
	if (answer.trim() !== "yes") {
		d.out("mfw grants: nothing was written.");
		return 1;
	}
	// Looked at again right before the write, since the question may have waited
	// long; `addRoots` refuses a grant that changed meanwhile.
	const now = (await knownProjects(d.home)).roots;
	if (plan.some(({ grant, root }) => now.get(grant.projectId) !== root)) {
		d.err(
			"mfw grants: what you were shown no longer holds, so nothing was written. Run it again.",
		);
		return 1;
	}
	try {
		await store.addRoots(plan);
	} catch (error) {
		d.err(`mfw grants: ${error instanceof Error ? error.message : "failed"}`);
		return 1;
	}
	d.out(`mfw grants: wrote ${plan.length} repository path(s).`);
	return 0;
}
