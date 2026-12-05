import type { BrokenHostFile } from "./broken-host-files.ts";
import type { WorkloadSecretGrantStore } from "./credentials.ts";
import { grantProblemSentence } from "./grant-file.ts";
import {
	type BlockedBy,
	blockedBy,
	type LandingBlock,
} from "./landing-block.ts";
import { quoteData } from "./lead/quote-data.ts";
import { ownRefusalSaid } from "./merge-approval.ts";
import type { CheckoutHold } from "./merge-holds.ts";
import type { OwnerDecision } from "./owner-decision.ts";
import type { ProjectBinding } from "./project-binding.ts";
import type { RunPodHeldPod } from "./runpod-account-service.ts";
import {
	DESTROYS,
	describeCap,
	describeHeldCost,
	type HeldVerdict,
	LOOK_BEFORE_REMOVING,
} from "./runpod-held.ts";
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
	| "runpod_lock"
	| "tokens"
	| "set_aside_database"
	| "pod_deleted"
	| "pod_held"
	| "pod_lost"
	| "remote_run"
	| "held_merge"
	| "checkout_elsewhere"
	| "landing_blocked"
	| "decision_ended";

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
	/**
	 * `repo`: from a project's files. `record`: copied from a record this
	 * machine keeps. `host`: worded or worked out by mfw from its records.
	 */
	by: "repo" | "record" | "host";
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
	/** The way out of a hold on merges (`InboxItem.holds`). */
	holds?: true;
	/** `checkout_elsewhere` only: the branches its card names (data). */
	checkout?: CheckoutHold;
	/** `landing_blocked` only: the branch (data), and who refused it. */
	blocked?: { branch: string; by: BlockedBy };
	/** `decision_ended` only: what of the owner's ended. */
	decision?: OwnerDecision["kind"];
	/** `pod_held` and `pod_lost`: whether the owner is needed (`HeldVerdict`). */
	held?: HeldVerdict["state"];
	/** `pod_lost` only: nothing is still working on it, so it may be put away. */
	dismissable?: true;
	/** It asks nothing of the owner: not urgent, whatever its kind. */
	informs?: true;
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
	/** The command deletes the machine with what is on it: a RunPod Pod's. */
	deletes?: true;
}

interface UnownedPod {
	podId: string;
}

/**
 * A Pod of mfw's own that it deleted other than at a run's own end or at the
 * owner's click. `why` is the reason or reasons on record, comma-separated.
 */
export interface DeletedPod {
	podId: string;
	why: string;
	at: number;
}

const DELETION: Record<string, string> = {
	account_hard_cap:
		"the account had more Pods, or a higher hourly price, than its hard caps allow",
	unknown_live_burn: "its hourly price could not be trusted",
	owned_non_live_pod: "RunPod reported it stopped",
	owned_orphan: "mfw's record of its lease said it had no Pod",
	cleanup_retry: "mfw finished a delete it had asked for before",
	untracked: "mfw had no lease recorded for it",
	project_missing: "its project was detached",
	run_missing: "its project records no such run",
	identity_mismatch: "its run's record names another lease",
	terminal: "its run was over",
	runtime_limit_reached: "it was past its runtime limit",
	spend_limit_reached: "it was past its spend limit",
	current_policy_rejects_lease: "the current RunPod policy no longer allows it",
	ssh_bootstrap_mismatch: "it did not carry the SSH key mfw made for it",
};

const deletionWhy = (why: string): string =>
	[
		...new Set(
			why
				.split(",")
				.map((one) => DELETION[one] ?? "it was not the Pod that was asked for"),
		),
	].join(", and ");

/** An instant to the minute, as a note says one: "2027-01-20 12:00 UTC". */
const minuteUtc = (ms: number): string =>
	`${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;

const record = (label: string, text: string): HostDatum => ({
	label,
	text,
	by: "record",
});

/** A row mfw words or works out itself, so it is not said to be copied. */
const composed = (label: string, text: string): HostDatum => ({
	label,
	text,
	by: "host",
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
	/** Since when the account's mutation lease has been lost, or null. */
	lockTrouble?: () => { since: number } | null;
	/** Pods in the latest listing that mfw has no record of renting. */
	unrentedPods?: () => Promise<number>;
	/** API tokens that no longer reach anything, told on this desk. */
	lostTokens?: () => Promise<readonly { id: string; name: string }[]>;
	remoteRuns?: () => Promise<readonly RemoteRunNote[]>;
	/** The hold on every merge while the checkout is not where mfw lands
	 *  (`merge-holds.ts`). */
	checkoutHold?: () => Promise<CheckoutHold | null>;
	/** The landings that keep failing, oldest first (`landing-block.ts`). */
	blockedLandings?: () => Promise<readonly LandingBlock[]>;
	/** The owner's picks and approvals (`owner-decision.ts`). */
	ownerDecisions?: () => Promise<readonly OwnerDecision[]>;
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
	/** This desk's share of the Pods mfw deleted lately (`DeletedPod`). */
	deletedPods?: () => Promise<readonly DeletedPod[]>;
	/** This desk's share of the Pods kept for a result, or lost with one. */
	heldPods?: () => Promise<readonly RunPodHeldPod[]>;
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

/** The way out of the checkout's hold; then how the owner moves where mfw
 *  lands instead, which no screen does. */
const CHECKOUT_ELSEWHERE =
	"Check out the branch mfw lands on in this folder: mfw carries on by itself. Restarting mfw does not move where work lands. To have it land on another branch instead, set integrationBranch for this project in mfw's config.json and restart mfw.";

const HELD_MERGE =
	"mfw does not merge or push this finished work from here: this machine's records give the run to another repository, as with a copy an older version ran. Stop merging it here ends this desk's job. The commit stays in this repository.";

/** The way out of a landing git keeps refusing. */
const LANDING_REFUSED =
	"git refuses each time mfw tries to put this work on the branch. What it said is below. To let it through, clear what git names in the project folder: move, commit or remove your own files, or delete a leftover lock file once no git command is running. mfw tries again when the folder changes, and every 15 minutes, and this note goes once the work lands. To drop a piece of work instead, move its task on the board.";

/** And of one mfw will not run git for: its check's words say what to do. */
const LANDING_NOT_RUN =
	"mfw will not run git where putting this work on the branch would take it, so the work waits. What its check says is below, with what to do about it. mfw tries again when the folder changes, and every 15 minutes, and this note goes once the work lands. To drop a piece of work instead, move its task on the board.";

/** And of one that fails in any other way. */
const LANDING_FAILED =
	"Each try to put this work on the branch has failed, and the server log says why. mfw tries again on its own, and this note goes once the work lands. To drop a piece of work instead, move its task on the board.";

const DECISION_ENDED =
	"Review each later result of this task: none of it lands by itself. The lead cannot split it, merge it with others or add tasks under it meanwhile. Why it ended is below. This note goes once work of the task lands, or when you close the task.";

/** The note's sentence, and the label over the quoted answer. */
const LANDING_SAYS: Record<BlockedBy, { sentence: string; label: string }> = {
	git: { sentence: LANDING_REFUSED, label: "What git said" },
	check: { sentence: LANDING_NOT_RUN, label: "What mfw’s check says" },
	error: { sentence: LANDING_FAILED, label: "" },
};

/** How much of the waiting work a note names; the rest is counted. */
const STUCK_NAMED = 5;

/** A value that says which thing is meant, shown whole however long it is. */
const inFull = (label: string, text: string): HostDatum => ({
	...record(label, text),
	whole: true,
});

/** The record's words for why a choice ended, said as mfw's where they are the
 *  queue's own refusal of a commit it may not land. */
const whyEnded = (why: string): HostDatum => {
	const own = ownRefusalSaid(why);
	return own
		? { ...composed("Why it ended", own), whole: true }
		: inFull("Why it ended", why);
};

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
				: `${
						run.state === "unreachable"
							? "mfw cannot reach this run's remote machine from here, so it can neither watch it nor stop it. It may be running and costing money. What it holds stays counted."
							: "This run ended, unconfirmed: mfw did not stop its remote machine, which may still be running and costing money. What it holds stays counted until you say the machine is gone."
					}${
						run.command !== null && run.deletes
							? ` The command below deletes the run's Pod. ${DESTROYS}`
							: ""
					}`,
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
									run.deletes
										? "Command that deletes its Pod and what is on it, to run yourself"
										: "Command that stops it, to run yourself",
									run.command,
								),
								command: true as const,
							},
						]),
			],
		});

	const elsewhere = await source.checkoutHold?.();
	if (elsewhere)
		notes.push({
			what: "checkout_elsewhere",
			subjects: [elsewhere.branch],
			target: null,
			holds: true,
			checkout: elsewhere,
			sentence: CHECKOUT_ELSEWHERE,
			data: [
				record("mfw lands on", elsewhere.branch),
				record(
					"Checked out when mfw started",
					elsewhere.found ?? "no branch (a detached HEAD)",
				),
			],
		});

	const stuck = (await source.blockedLandings?.()) ?? [];
	const [first] = stuck;
	if (first) {
		// The last refusal's words, of whichever work it was.
		const refused = stuck
			.filter((b) => b.said !== null)
			.sort((a, b) => b.lastAt - a.lastAt)[0];
		const shownOf = refused ?? first;
		const by = blockedBy(shownOf);
		notes.push({
			what: "landing_blocked",
			subjects: stuck.map((b) => b.runId).sort(),
			target: "run",
			runId: first.runId,
			holds: true,
			blocked: { branch: shownOf.target, by },
			sentence: LANDING_SAYS[by].sentence,
			data: [
				record("Branch", shownOf.target),
				...(refused?.said
					? [inFull(LANDING_SAYS[by].label, refused.said)]
					: []),
				...stuck
					.slice(0, STUCK_NAMED)
					.map((b) => record("Waiting work", b.taskId ?? b.runId)),
				...(stuck.length > STUCK_NAMED
					? [
							composed(
								"And more waiting work",
								String(stuck.length - STUCK_NAMED),
							),
						]
					: []),
			],
		});
	}

	for (const {
		taskId,
		kind,
		runId,
		ended,
	} of (await source.ownerDecisions?.()) ?? [])
		if (ended)
			notes.push({
				what: "decision_ended",
				subjects: [taskId, String(ended.at)],
				target: "run",
				runId,
				holds: true,
				decision: kind,
				sentence: DECISION_ENDED,
				data: [record("Task", taskId), whyEnded(ended.why)],
			});

	for (const held of (await source.heldMerges?.()) ?? [])
		notes.push({
			what: "held_merge",
			subjects: [held.runId],
			target: "run",
			runId: held.runId,
			mergeJobId: held.jobId,
			holds: true,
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

	for (const pod of (await source.heldPods?.()) ?? []) {
		const { verdict } = pod;
		const lost = verdict.state === "lost";
		notes.push({
			what: lost ? "pod_lost" : "pod_held",
			// A change of what is true, not of the running cost, is a new note.
			subjects: [
				pod.podId,
				verdict.state,
				...pod.facts.limits,
				...(pod.overSpend ? ["over-spend"] : []),
				...(pod.overRuntime ? ["over-runtime"] : []),
			],
			target: "runpod",
			held: verdict.state,
			...(verdict.dismissable ? { dismissable: true as const } : {}),
			// What is true now and what is asked, from the one place both are
			// decided (`runpod-held.ts`).
			sentence: `${verdict.now} ${verdict.todo}`,
			data: [
				record("Pod", pod.podId),
				record("Run", pod.runId),
				...(verdict.why.length > 0
					? [composed("Past what it was allowed", verdict.why.join("; "))]
					: []),
				composed(
					lost ? "What it cost" : "What it costs",
					describeHeldCost(pod),
				),
			],
		});
	}

	const deleted = [...((await source.deletedPods?.()) ?? [])].sort(
		(a, b) => a.at - b.at || a.podId.localeCompare(b.podId),
	);
	if (deleted.length > 0)
		notes.push({
			what: "pod_deleted",
			subjects: sorted(deleted.map((p) => p.podId)),
			target: "runpod",
			sentence:
				"mfw deleted a RunPod Pod of its own, other than at the end of its run. It may have been working normally: when another owner's Pods put the account over a cap, one of mfw's healthy Pods can be the one that goes. mfw does not delete a Pod while it knows that a run's result may be only on it.",
			data: deleted
				.slice(-6)
				.map((p) =>
					composed(
						"Deleted Pod and why",
						`${p.podId}, ${minuteUtc(p.at)}: ${deletionWhy(p.why)}`,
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
			sentence: `No attached project and repository owns ${pods.length} RunPod Pod(s), so mfw will not stop, delete or take them over, and offers no command that would. They may be running and costing money. Remote dispatch to RunPod stays closed while they exist. Look at each in the RunPod console. ${LOOK_BEFORE_REMOVING}${cap ? ` Also, ${cap}.` : ""}`,
			data: [record("Pods", pods.map((p) => p.podId).join(", "))],
		});
	else if (cap) {
		const said = describeCap(cap, (await source.unrentedPods?.()) ?? 0);
		notes.push({
			what: "runpod_cap",
			subjects: [cap],
			target: "runpod",
			sentence: said.sentence,
			// What is asked about a Pod kept for a result is that Pod's own note.
			...(said.asks ? {} : { informs: true as const }),
			data: [],
		});
	}

	const lost = source.lockTrouble?.() ?? null;
	if (lost)
		notes.push({
			what: "runpod_lock",
			// One note for as long as it lasts.
			subjects: [String(lost.since)],
			target: "runpod",
			sentence:
				"mfw's lock on the RunPod account ran out, or was taken, while mfw was changing the account, and has not been renewed since. Another mfw process may change the account at the same time. mfw goes on trying; the server log has the error.",
			data: [record("Lost since", minuteUtc(lost.since))],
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
