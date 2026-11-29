import type { BrokenHostFile } from "./broken-host-files.ts";
import type { WorkloadSecretGrantStore } from "./credentials.ts";
import { grantProblemSentence } from "./grant-file.ts";
import { quoteData } from "./lead/quote-data.ts";
import type { ProjectBinding } from "./project-binding.ts";
import { jsonLiteral, strandedToTell } from "./stranded-grants.ts";

/**
 * What the host holds that touches this desk and that mfw will not act on by
 * itself (`project-binding.ts`): it is said, with what to do, so that nothing
 * is lost, or left running, without a word.
 *
 * `sentence` is mfw's own and holds no data. Every id, name, path and command
 * is in `data`, where a screen draws it as a quotation.
 */
export type HostNoteKind =
	| "secret_grants"
	| "grants_file"
	| "host_file"
	| "leases"
	| "pods"
	| "runpod_cap"
	| "tokens"
	| "set_aside_database"
	| "pod_deleted"
	| "remote_run"
	| "held_merge";

/** The screen that has what the note is about, where there is one. */
export type HostTarget =
	| "runpod"
	| "resources"
	| "desk-settings"
	| "settings"
	| "run";

interface HostDatum {
	label: string;
	text: string;
	/** `repo`: from a project's files. `record`: copied from a record this machine keeps. */
	by: "repo" | "record";
	/** What says which thing is meant, such as an id or a path: never cut. */
	whole?: true;
	/**
	 * A command the owner runs, which only `sshStopCommand` and
	 * `podRemoveCommand` write, from parts they checked. Its shell quotes are
	 * part of it, so no form of a note rewrites it.
	 */
	command?: true;
}

export interface HostNote {
	what: HostNoteKind;
	/** Tells one note from the next, so a dismissal ends when what it was about changes. */
	subjects: string[];
	target: HostTarget | null;
	sentence: string;
	data: HostDatum[];
	runId?: string;
	/** `remote_run` only: whether mfw has stopped tracking it. */
	remote?: "unreachable" | "unconfirmed";
	/** `remote_run` only: the run is a local one that belongs to another folder. */
	local?: true;
	/** `held_merge` only: the job its action ends. */
	mergeJobId?: number;
}

interface UnboundLeaseNote {
	id: string;
	runId: string | null;
	semaphores: string[];
	other: boolean;
}

/** A run mfw does not act on, and how to stop a remote one by hand. */
export interface RemoteRunNote {
	runId: string;
	state: "unreachable" | "unconfirmed";
	local?: true;
	/** The Pod or host, as recorded. */
	where: string;
	/** The command that stops it, or null when the host's own records give none. */
	command: string | null;
	/** What only the project's database says of the machine, when the host cannot. */
	claimed?: string;
	/** This desk's own run has the Codex login, by the host's record of who has it. */
	codexLogin?: true;
}

interface UnownedPod {
	podId: string;
}

/** A Pod of mfw's own that a RunPod account cap made it delete. */
export interface CapDeletedPod {
	podId: string;
	why: "account_hard_cap" | "unknown_live_burn";
	at: number;
}

const CAP_DELETION: Record<CapDeletedPod["why"], string> = {
	account_hard_cap:
		"the account had more Pods, or a higher hourly price, than its hard caps allow",
	unknown_live_burn: "its hourly price could not be trusted",
};

const record = (label: string, text: string): HostDatum => ({
	label,
	text,
	by: "record",
});

const sorted = (values: readonly string[]) => [...values].sort();

export interface HostNoteSources {
	binding: ProjectBinding;
	grants?: WorkloadSecretGrantStore;
	/** Every attached project, this one among them. */
	projects?: () => readonly ProjectBinding[];
	/** Leases naming no binding that this desk is told about. */
	leases: readonly UnboundLeaseNote[];
	/** RunPod Pods left running because no attached project owns them. */
	unownedPods: () => Promise<readonly UnownedPod[]>;
	/** Why the account's hard caps are not being enforced, on the desk that says it. */
	capProblem?: () => string | null;
	/** API tokens that no longer reach anything, told on this desk. */
	lostTokens?: () => Promise<readonly { id: string; name: string }[]>;
	remoteRuns?: () => Promise<readonly RemoteRunNote[]>;
	/** Finished work whose merge is held (`MergeQueue.heldJobs`). */
	heldMerges?: () => Promise<
		readonly {
			jobId: number;
			runId: string;
			sha: string | null;
			root: string | null;
		}[]
	>;
	/** Where the database this repository came with is now, when it was not its own. */
	setAside?: () => Promise<string | null>;
	/** This desk's share of the Pods mfw deleted lately to keep the account's caps. */
	capDeleted?: () => Promise<readonly CapDeletedPod[]>;
	/** Other hand-edited host files that cannot be used (`broken-host-files.ts`). */
	brokenFiles?: () => Promise<readonly BrokenHostFile[]>;
}

const localRunSentence: Record<RemoteRunNote["state"], string> = {
	unreachable:
		"It keeps its task claim, its slots and its place among this desk's runs. To free them: Stop tracking it, then Close it here. Why: it may be another folder or project's, as in a copied repository, so mfw leaves it alone.",
	unconfirmed:
		"mfw no longer tracks it, and stopped nothing. It still keeps its task claim, its slots and its place among this desk's runs. To free them: Close it here. Nothing in another folder is touched.",
};

/** Closing a held run releases what this desk holds for it, never the login its processes have. */
const HAS_CODEX_LOGIN =
	" It has the Codex login, and nothing here gives that back: other Codex agents that need the login wait until no process of this run is left on this machine.";

const HELD_MERGE =
	"mfw does not merge or push this finished work from here: this machine's records give the run to another repository, as with a copy an older version ran. Stop merging it here ends this desk's job. The commit stays in this repository.";

/** A value that says which thing is meant, shown whole however long it is. */
const inFull = (label: string, text: string): HostDatum => ({
	...record(label, text),
	whole: true,
});

/** How many grants a note spells out; `mfw grants regrant` lists every one. */
const SPELLED_GRANTS = 5;

/**
 * The secret grants this desk speaks of, which give nothing. The values a grant
 * names are shown to know it by: a screen may add a mark of its own to a name,
 * so the owner takes none of them from here.
 */
async function grantNotes(source: HostNoteSources): Promise<HostNote[]> {
	if (!source.grants) return [];
	const notes: HostNote[] = [];
	const grants = await source.grants.list();
	const projects = [
		source.binding,
		...(source.projects?.() ?? []).filter(
			(p) => p.root !== source.binding.root,
		),
	];

	const stranded = strandedToTell(source.binding, projects, grants);
	if (stranded.length > 0) {
		const more = stranded.length - SPELLED_GRANTS;
		notes.push({
			what: "secret_grants",
			subjects: [...sorted(stranded.map((g) => g.id)), "stranded"],
			target: null,
			sentence:
				'These secret grants are for none of the projects mfw has attached now, so none of those gets their secrets, and a run of one that selects such a grant fails to start. A grant works only for a project with both the id and the path it names. If the project one names is only not attached now, change nothing. mfw does not change which project a grant belongs to. To give one to a project, edit $MFW_HOME/workload-secret-grants.json yourself: in that grant\'s entry, set "projectId" and "root" to that project\'s. Give a secret only to the project you mean to hold it, never to a copy of it. Take no value from this note, which may add marks of its own to a name: mfw grants regrant prints each exactly, with the attached projects\' ids and paths.',
			data: [
				...stranded
					.slice(0, SPELLED_GRANTS)
					.flatMap((grant) => [
						record("Grant", grant.id),
						record("Would give", grant.environment),
						inFull("Names the project id", jsonLiteral(grant.projectId)),
						inFull(
							"Names the path",
							grant.root === undefined ? "none" : jsonLiteral(grant.root),
						),
					]),
				...(more > 0 ? [record("Grants not shown here", `${more} more`)] : []),
			],
		});
	}

	const pathless = (await source.grants.notBoundTo(source.binding)).filter(
		(id) => grants.find((g) => g.id === id)?.root === undefined,
	);
	if (pathless.length > 0)
		notes.push({
			what: "secret_grants",
			subjects: sorted(pathless),
			target: null,
			sentence:
				"Some secret grants name this project's identity but no repository path, so they grant nothing. On this machine, run mfw grants regrant: where it can tell the path, it shows each grant with it and writes it only after you type yes. Where it cannot, it says how the file is edited.",
			data: [
				record("Grants", sorted(pathless).join(", ")),
				inFull("This repository", source.binding.root),
			],
		});
	return notes;
}

export async function collectHostNotes(
	source: HostNoteSources,
): Promise<HostNote[]> {
	const notes: HostNote[] = [];

	for (const run of (await source.remoteRuns?.()) ?? [])
		notes.push({
			what: "remote_run",
			subjects: [run.runId, run.state],
			target: "run",
			runId: run.runId,
			remote: run.state,
			...(run.local ? { local: true as const } : {}),
			sentence: run.local
				? `${localRunSentence[run.state]}${run.codexLogin ? HAS_CODEX_LOGIN : ""}`
				: run.state === "unreachable"
					? "mfw cannot reach this run's remote machine from here, so it can neither watch it nor stop it. It may be running and costing money. What it holds stays counted."
					: "This run ended, unconfirmed: mfw did not stop its remote machine, which may still be running and costing money. What it holds stays counted until you say the machine is gone.",
			data: [
				record("Run", run.runId),
				record("Where", run.where),
				...(run.claimed
					? [
							{
								label: "What the project's files name",
								text: run.claimed,
								by: "repo" as const,
							},
						]
					: []),
				...(run.command === null
					? []
					: [
							{
								...record(
									"Command that stops it, to run yourself",
									run.command,
								),
								command: true as const,
							},
						]),
			],
		});

	for (const held of (await source.heldMerges?.()) ?? [])
		notes.push({
			what: "held_merge",
			subjects: [held.runId],
			target: "run",
			runId: held.runId,
			mergeJobId: held.jobId,
			sentence: HELD_MERGE,
			data: [
				record("Run", held.runId),
				record(
					"Given to",
					held.root ?? "another project this machine has records of",
				),
				...(held.sha ? [record("Commit", held.sha)] : []),
			],
		});

	const aside = (await source.setAside?.()) ?? null;
	if (aside !== null)
		notes.push({
			what: "set_aside_database",
			subjects: [aside.slice(aside.lastIndexOf("/") + 1)],
			target: null,
			sentence:
				"This repository came with a database that mfw did not create for it, as a copied or moved repository does. mfw set it aside without using it, and started a fresh one, so nothing recorded in it is acted on here. Nothing was deleted. For a copy, nothing needs doing. If the history is this project's own (you moved it here, or used it with another mfw home): stop the server and run mfw adopt-database with this repository's path. It shows what would be taken over and asks first.",
			data: [
				record("Set aside in", aside),
				record("This repository", source.binding.root),
			],
		});

	const deleted = [...((await source.capDeleted?.()) ?? [])].sort(
		(a, b) => a.at - b.at || a.podId.localeCompare(b.podId),
	);
	if (deleted.length > 0)
		notes.push({
			what: "pod_deleted",
			subjects: sorted(deleted.map((p) => p.podId)),
			target: "runpod",
			sentence:
				"To keep the RunPod account within its caps, mfw deleted a Pod of its own, which may have been working normally. It deletes only Pods it may delete: when another owner's Pods put the account over a cap, one of mfw's healthy Pods can be the one that goes.",
			data: deleted
				.slice(-6)
				.map((p) =>
					record(
						"Deleted Pod and why",
						`${p.podId}, ${new Date(p.at).toISOString().slice(0, 16).replace("T", " ")} UTC: ${CAP_DELETION[p.why]}`,
					),
				),
		});

	const pods = [...(await source.unownedPods())].sort((a, b) =>
		a.podId.localeCompare(b.podId),
	);
	const cap = source.capProblem?.() ?? null;
	if (pods.length > 0)
		notes.push({
			what: "pods",
			subjects: [...pods.map((p) => p.podId), ...(cap ? ["cap"] : [])],
			target: "runpod",
			sentence: `No attached project and repository owns ${pods.length} RunPod Pod(s), so mfw will not stop, delete or take them over, and offers no command that would. They may be running and costing money. Remote dispatch to RunPod stays closed while they exist. Look at each in the RunPod console and remove what you do not need.${cap ? ` Also, ${cap}.` : ""}`,
			data: [record("Pods", pods.map((p) => p.podId).join(", "))],
		});
	else if (cap)
		notes.push({
			what: "runpod_cap",
			subjects: [cap],
			target: "runpod",
			sentence: `The RunPod account's hard caps need you: ${cap}. Look at the account's Pods and remove what you do not need.`,
			data: [],
		});

	const problem = await source.grants?.problem();
	if (problem)
		notes.push({
			what: "grants_file",
			subjects: [
				problem.kind,
				`${problem.at?.line ?? 0}:${problem.at?.column ?? 0}`,
				...sorted(problem.entries),
			],
			target: null,
			sentence: `${grantProblemSentence(problem)} Fix the file; mfw reads it again by itself.`,
			data: [
				record("File", source.grants?.filePath ?? ""),
				...(problem.entries.length > 0
					? [record("Entries left out", problem.entries.join(", "))]
					: []),
			],
		});

	for (const file of (await source.brokenFiles?.()) ?? [])
		notes.push({
			what: "host_file",
			subjects: [file.path, `${file.at?.line ?? 0}:${file.at?.column ?? 0}`],
			target: null,
			sentence: `A file on this machine that you edit by hand cannot be used${file.at ? ` (it stops being valid JSON at line ${file.at.line}, column ${file.at.column})` : ""}. What it declares is left out until it is fixed; mfw will not rewrite it.`,
			data: [record("File", file.path)],
		});

	notes.push(...(await grantNotes(source)));

	if (source.leases.length > 0) {
		const leases = [...source.leases].sort((a, b) => a.id.localeCompare(b.id));
		const semaphores = sorted([
			...new Set(leases.flatMap((l) => l.semaphores)),
		]);
		const onHost = leases.some((l) => l.other);
		notes.push({
			what: "leases",
			subjects: leases.map((l) => l.id),
			target: semaphores.length > 0 && !onHost ? "desk-settings" : "resources",
			sentence: `${leases.length} resource lease(s) from before this upgrade cannot be tied to a run that an attached project records. Each may still hold what it was given: one on a project resource counts against every project resource of that name, on every desk, until it is released. mfw releases one if it can prove its process is gone, and attaching the project that records its run moves it there. Otherwise release it by force once nothing uses what it holds: a project resource in this desk's settings, under resources; a machine resource on the Resources page.`,
			data: [
				record("Leases", leases.map((l) => l.id).join(", ")),
				...(semaphores.length > 0
					? [
							record(
								"Project resources they count against",
								semaphores.join(", "),
							),
						]
					: []),
				...(leases.some((l) => l.runId)
					? [
							record(
								"Runs",
								leases.flatMap((l) => (l.runId ? [l.runId] : [])).join(", "),
							),
						]
					: []),
			],
		});
	}

	const tokens = (await source.lostTokens?.()) ?? [];
	if (tokens.length > 0)
		notes.push({
			what: "tokens",
			subjects: sorted(tokens.map((t) => t.id)),
			target: "settings",
			sentence:
				"Some API tokens were made for a project by its name only. Since this upgrade they reach nothing. Make new ones for what still needs them, and revoke the old ones.",
			data: [record("Tokens", sorted(tokens.map((t) => t.name)).join(", "))],
		});
	return notes;
}

/** How long a datum may be that a note shows whole: any path, or an id. */
export const WHOLE_DATUM = 8192;

/** A note as one plain text, for what shows no frames: its data stays in quotation marks. */
export const hostNoteText = (note: HostNote): string =>
	[
		note.sentence,
		...note.data.map(
			(d) =>
				`${d.label}: “${d.command ? d.text : quoteData(d.text, d.whole ? WHOLE_DATUM : 600, "repo")}”.`,
		),
	].join(" ");

/**
 * A command is offered only when every part of it needs no shell quoting: it is
 * meant to be copied and run, a screen draws it as quoted data, and the parts
 * come from records. Otherwise the note names the machine and offers none.
 */
const PLAIN_WORD = /^[A-Za-z0-9_][A-Za-z0-9_.:-]*$/;
const PLAIN_PATH = /^\/[A-Za-z0-9_./-]+$/;

/** A longer command could not be shown whole, and part of one is never offered. */
const MAX_COMMAND = 500;

const whole = (command: string): string | null =>
	command.length <= MAX_COMMAND ? command : null;

export const podRemoveCommand = (podId: string): string | null =>
	PLAIN_WORD.test(podId) ? whole(`runpodctl pod delete ${podId}`) : null;

/** A run's own folder: it ends in the 32 hex characters that name one run. */
const RUN_DIRECTORY =
	/^(?:\/(?!\.\.?\/)[A-Za-z0-9_.-]+)+\/([0-9a-f])([0-9a-f]{31})$/;

/**
 * Stops what runs out of one run's directory on an SSH host. `pkill -f` reads
 * a regular expression: every `.` is matched as itself, and the pattern holds
 * the run's own 32-character marker, so it matches no other run. One character
 * of the marker is put in brackets so that the pattern never matches the shell
 * that carries it. Null for any other shape of directory.
 */
export function sshStopCommand(
	host: { user: string; address: string; port: number },
	directory: string,
): string | null {
	const run = RUN_DIRECTORY.exec(directory);
	if (
		!run ||
		!PLAIN_PATH.test(directory) ||
		!PLAIN_WORD.test(host.user) ||
		!PLAIN_WORD.test(host.address)
	)
		return null;
	const [, first = "", rest = ""] = run;
	const parent = directory.slice(0, -33).replaceAll(".", "[.]");
	return whole(
		`ssh -p ${Math.trunc(host.port)} ${host.user}@${host.address} "pkill -f -- '${parent}/[${first}]${rest}/'"`,
	);
}
