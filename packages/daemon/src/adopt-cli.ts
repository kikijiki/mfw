import { join } from "node:path";
import { errorText } from "@mfw/board-core";
import { mutateConfig, normalizeRoot } from "./config.ts";
import { moveBrainTranscripts } from "./containment/brain-transcript.ts";
import {
	type AdoptionPlan,
	AdoptionRefused,
	applyAdoption,
	type DatabaseOrigin,
	planAdoption,
} from "./database-binding.ts";
import {
	assertPlainStateDir,
	isSameFolder,
	moveRunClones,
	StateFolderRefused,
} from "./ownership.ts";
import {
	canonicalRoot,
	type ProjectBinding,
	projectBinding,
	projectRef,
	readProjectBinding,
} from "./project-binding.ts";
import { acquireDaemonLock, DaemonLockError } from "./resources/daemon-lock.ts";
import { renewProjectIdentity } from "./resources/identity.ts";
import { openResourceStore, type ResourceStore } from "./resources/store.ts";
import { shown } from "./terminal-text.ts";

/**
 * `mfw adopt-database <repository>`: give a project its history back, after a
 * move, or after this machine's records of it were lost. The database was set
 * aside when the repository was attached (`database-binding.ts`), or is still
 * in place if it was not attached since. Taking it lets its rows act, so it is
 * the owner's: what it holds is shown first, nothing happens without a typed
 * answer at a terminal, and only with the server stopped.
 */
interface AdoptCliDeps {
	home: string;
	env: Record<string, string | undefined>;
	out: (line: string) => void;
	err: (line: string) => void;
	/** One line typed at a terminal, or null when there is no terminal. */
	ask: (question: string) => Promise<string | null>;
}

const USAGE =
	"usage: mfw adopt-database <repository path> [set-aside name]   (take back a project's history, as after a move; shows it and asks first; the server must be stopped)";

/** What is typed for a database this machine knows nothing about. */
const UNKNOWN_ANSWER = "it is mine";

/** A message that names a path, for a terminal: nothing in it moves the cursor. */
const spelled = (message: string): string => shown(message).slice(1, -1);

/** The warnings come last, so nothing out of the database can push them away. */
function describe(
	plan: AdoptionPlan,
	root: string,
	renewsFor: string | null,
): string[] {
	return [
		...(plan.others.length > 0
			? [
					"Also set aside here (name one after the repository path to take it instead):",
					...plan.others.map((name) => `  ${shown(name)}`),
				]
			: []),
		"This database would be taken as this project's:",
		`  held in           ${shown(plan.folder)}`,
		`  made for          ${plan.from ? shown(plan.from.root) : "unknown"}`,
		`  adopted into      ${shown(root)}`,
		`  runs recorded     ${plan.runs}`,
		`  runs not over     ${plan.openRunCount}`,
		...plan.openRuns.map(
			(r) => `    ${shown(r.id)} ${shown(r.state)} on ${shown(r.target)}`,
		),
		...(plan.openRunCount > plan.openRuns.length
			? [`    and ${plan.openRunCount - plan.openRuns.length} more`]
			: []),
		`  open admissions   ${plan.openAdmissions}`,
		`  merges not done   ${plan.pendingMerges} (the server may land and push them once it starts)`,
		...(plan.from
			? ["Capacity this machine holds for those runs moves to this repository."]
			: [
					"This machine has no record of creating this database. Another mfw home or a lost host.db looks like this, and so does a database that came with a repository somebody else made.",
					"Take it only if you know it is this project's own: what it records will act on this machine.",
					"No id or path it was filed under before is taken as this project's: finished work waiting to merge from it is held, with a note, where this machine's records give its run to one of them.",
				]),
		...(renewsFor === null
			? []
			: [
					`This repository gets an identity of its own: this machine knows the one it states at ${shown(renewsFor)}. Nothing there is changed.`,
				]),
		"Secret grants, trigger arming, tokens and remote machines do NOT move: give them again, and see to remote machines yourself.",
		"The database in use now is set aside, not deleted.",
	];
}

/** Move what this machine filed under the binding a database was made for. */
async function takeOver(
	home: string,
	store: ResourceStore,
	to: ProjectBinding,
	from: DatabaseOrigin,
	ids: { runIds: ReadonlySet<string>; requestKeys: ReadonlySet<string> },
): Promise<number> {
	const ref = projectRef(to);
	const moved = await store.rebindProject({ from: from.ref, to: ref, ...ids });
	await store.rebindCharges(from.ref, ref);
	await moveBrainTranscripts(home, from.ref, ref);
	await moveRunClones(join(home, "workspaces"), ids.runIds, from.root, to.root);
	// The configured project follows it, unless the new path has its own entry.
	await mutateConfig(home, (config) => {
		const at = (root: string) =>
			config.projects.find((p) => normalizeRoot(p.root) === root);
		const entry = at(from.root);
		if (entry && !at(to.root)) entry.root = to.root;
	});
	return moved;
}

export async function runAdoptCommand(
	args: readonly string[],
	d: AdoptCliDeps,
): Promise<number> {
	if (args[0] === "--help" || args[0] === "-h") {
		d.out(USAGE);
		return 0;
	}
	const [path, named, ...extra] = args;
	if (!path || path.startsWith("-") || extra.length > 0) {
		d.err(USAGE);
		return 2;
	}
	if (d.env.MFW_RUN_ID) {
		d.err(
			"mfw adopt-database: only the owner adopts a database; this was started by a run.",
		);
		return 1;
	}
	let lock: Awaited<ReturnType<typeof acquireDaemonLock>>;
	try {
		lock = await acquireDaemonLock(d.home, {
			processBootId: "adopt-cli",
			timeoutMs: 500,
		});
	} catch (error) {
		if (!(error instanceof DaemonLockError)) throw error;
		d.err(
			error.busy
				? "mfw adopt-database: stop the mfw server first; nothing was changed."
				: `mfw adopt-database: ${error.message}`,
		);
		return 1;
	}
	try {
		const root = canonicalRoot(path);
		try {
			await assertPlainStateDir(root);
		} catch (error) {
			if (!(error instanceof StateFolderRefused)) throw error;
			// Its sentence, then the paths in quotes: nothing in a name moves the cursor.
			d.err(`mfw adopt-database: ${errorText(error)}`);
			return 1;
		}
		const binding = await readProjectBinding(root);
		if (!binding) {
			d.err(
				`mfw adopt-database: ${shown(root)} has no mfw identity, so there is no history here to take back.`,
			);
			return 1;
		}
		const store = await openResourceStore(d.home, {
			processBootId: "adopt-cli",
			kernelBootId: null,
		});
		try {
			const plan = await planAdoption({
				binding,
				records: store,
				identityAt: async (at) =>
					(await readProjectBinding(at))?.projectId ?? null,
				...(named === undefined ? {} : { named }),
			});
			// An identity the host knows at another path (a project moved and not
			// attached since, or one attach refused) cannot be attached under.
			const known = await store.bindingRoot(binding.projectId);
			const elsewhere =
				plan.from?.projectId === binding.projectId &&
				plan.from.root !== binding.root
					? plan.from.root
					: known !== null && known !== binding.root
						? known
						: null;
			if (
				elsewhere !== null &&
				(await isSameFolder(
					join(elsewhere, ".mfw"),
					join(binding.root, ".mfw"),
				))
			)
				throw new AdoptionRefused(
					`${elsewhere} is this same folder by another path: attach it there.`,
				);
			for (const line of describe(plan, binding.root, elsewhere)) d.out(line);
			const wanted = plan.from ? "yes" : UNKNOWN_ANSWER;
			const answer = await d.ask(`Type ${wanted} to adopt it: `);
			if (answer === null) {
				d.err(
					"mfw adopt-database: run this at a terminal; nothing was changed.",
				);
				return 1;
			}
			if (answer.trim() !== wanted) {
				(plan.from ? d.out : d.err)(
					plan.from
						? "mfw adopt-database: nothing was changed."
						: "mfw adopt-database: this machine has no record of creating that database, and you did not say it is yours. Nothing was changed.",
				);
				return 1;
			}
			const mfwDir = join(binding.root, ".mfw");
			// Only now, on the owner's word, is another identity written here.
			const adopting =
				elsewhere !== null
					? projectBinding((await renewProjectIdentity(mfwDir)).id, root)
					: binding;
			const done = await applyAdoption({
				mfwDir,
				binding: adopting,
				plan,
				records: store,
				takeOver: (from, ids) => takeOver(d.home, store, adopting, from, ids),
			});
			d.out(
				`mfw adopt-database: adopted. Moved ${done.moved} host capacity record(s).${done.replaced ? ` The database that was in use is in ${shown(done.replaced)}.` : ""} Start the server again.`,
			);
			return 0;
		} catch (error) {
			if (!(error instanceof AdoptionRefused)) throw error;
			// First, quoted and one to a line: mfw's own words come after them.
			for (const name of error.names) d.err(`  ${shown(name)}`);
			d.err(
				`mfw adopt-database: ${spelled(error.message)} Nothing was changed.`,
			);
			return 1;
		} finally {
			store.close();
		}
	} finally {
		await lock.release();
	}
}
