import {
	type Principal,
	type TokenPrincipal,
	UNBOUND_PROJECT,
} from "@mfw/daemon/auth/service";
import type { TokenScope } from "@mfw/daemon/auth/tokens";

/**
 * What an API token may call. Every procedure on the router is declared here,
 * either with the scope it needs or as owner-only, and a test holds this list
 * equal to the router. At runtime anything not declared is refused, so a new
 * procedure is unreachable by tokens until someone decides otherwise.
 *
 * A scope alone is not enough for writes. A task's `verification` holds shell
 * commands, its routing fields choose where work runs, and a task that is not
 * parked in backlog can be promoted and dispatched. So each write names the
 * input fields a token may send: anything else is refused, not ignored.
 */

type Check = (
	input: Record<string, unknown>,
	scopes: readonly TokenScope[],
) => string | null;

// These rules see input only. What a write may do given the task's CURRENT
// state (dispatchable, parked, finished) is enforced under the board lock in
// `TaskService`, from the `token` option the task procedures pass.

interface TokenRule {
	scope: TokenScope;
	/**
	 * `global` reads across projects, so a project-restricted token cannot call
	 * it. `stream` names no project in its input: each TOPIC it carries is
	 * checked against the token's project and scope (`topicRefusal`).
	 */
	binding: "project" | "global" | "stream";
	check?: Check;
}

function extraKey(
	value: Record<string, unknown>,
	allowed: readonly string[],
): string | undefined {
	return Object.keys(value).find((k) => !allowed.includes(k));
}

const onlyFields =
	(allowed: readonly string[]): Check =>
	(input) => {
		const extra = extraKey(input, ["project", ...allowed]);
		return extra ? `field '${extra}' is not available to API tokens` : null;
	};

const isRecord = (v: unknown): v is Record<string, unknown> =>
	typeof v === "object" && v !== null && !Array.isArray(v);

const CREATE_FIELDS = [
	"title",
	"body",
	"type",
	"priority",
	"size",
	"labels",
	"dependsOn",
	"criteria",
	"status",
];
// Not `labels`: a patch replaces the list, and `review:agent` selects the reviewer.
const PATCH_FIELDS = ["title", "body", "priority", "size"];

const checkCreate: Check = (input) => {
	const fields = onlyFields(CREATE_FIELDS)(input, []);
	if (fields) return fields;
	if (input.status !== undefined && input.status !== "backlog")
		return "an API token can only create tasks in backlog";
	if (
		Array.isArray(input.labels) &&
		input.labels.some((l) => typeof l === "string" && /^\s*review:/i.test(l))
	)
		return "an API token cannot set a review label";
	if (
		Array.isArray(input.criteria) &&
		input.criteria.some((c) => isRecord(c) && c.checked === true)
	)
		return "an API token cannot create a criterion already checked";
	return null;
};

const checkUpdate: Check = (input, scopes) => {
	const fields = onlyFields(["id", "baseRev", "patch"])(input, []);
	if (fields) return fields;
	if (!isRecord(input.patch)) return "patch must be an object";
	// Dropping a dependency can release work that was waiting to dispatch.
	const allowed = scopes.includes("runs:act")
		? [...PATCH_FIELDS, "dependsOn"]
		: PATCH_FIELDS;
	const extra = extraKey(input.patch, allowed);
	return extra ? `field '${extra}' is not available to this token` : null;
};

const checkCriteria: Check = (input, scopes) => {
	const fields = onlyFields(["id", "baseRev", "op"])(input, []);
	if (fields) return fields;
	const op = isRecord(input.op) ? input.op.op : undefined;
	if (op === "edit") return null;
	if (op === "add")
		return isRecord(input.op) && input.op.checked === true
			? "an API token cannot add a criterion already checked"
			: null;
	return scopes.includes("runs:act")
		? null
		: "checking or removing a criterion needs the runs:act scope";
};

const checkMove: Check = (input, scopes) => {
	const fields = onlyFields(["id", "to", "reason"])(input, []);
	if (fields) return fields;
	if (input.to === "backlog") return null;
	if (input.to === "ready")
		return scopes.includes("runs:act")
			? null
			: "moving a task to ready dispatches it and needs the runs:act scope";
	return "an API token can only move a task to backlog or ready";
};

const status = (binding: TokenRule["binding"]): TokenRule => ({
	scope: "status:read",
	binding,
});
const boardRead: TokenRule = { scope: "board:read", binding: "project" };
const boardWrite = (check: Check): TokenRule => ({
	scope: "board:write",
	binding: "project",
	check,
});
const runs = (check?: Check): TokenRule => ({
	scope: "runs:act",
	binding: "project",
	...(check ? { check } : {}),
});

export const TOKEN_PROCEDURES: ReadonlyMap<string, TokenRule> = new Map([
	["system.health", status("global")],
	["inbox.list", status("global")],
	["inbox.headlines", status("global")],
	["runs.active", status("global")],
	["system.scheduler.status", status("project")],
	["system.metrics", status("project")],

	["tasks.list", boardRead],
	["tasks.get", boardRead],
	["tasks.graph", boardRead],
	["tasks.rollup", boardRead],
	["tasks.now", boardRead],
	["tasks.search", boardRead],
	["tasks.getSpec", boardRead],
	["board.schema", boardRead],
	["adrs.list", boardRead],
	["adrs.get", boardRead],
	["clarify.list", boardRead],
	["clarify.get", boardRead],
	["clarify.getForTask", boardRead],
	["system.taskTrace", boardRead],
	["events.list", boardRead],
	["events.latestSeq", boardRead],
	// The one push stream per tab. Opening it needs only status:read; what it
	// CARRIES is gated per topic by `topicRefusal` (board:read for a project's
	// events, runs:act for a task run's transcript, no usage meters).
	["live.stream", status("stream")],
	[
		"live.subscribe",
		{ ...status("stream"), check: onlyFields(["streamId", "topics"]) },
	],

	["tasks.create", boardWrite(checkCreate)],
	["tasks.update", boardWrite(checkUpdate)],
	["tasks.criteria", boardWrite(checkCriteria)],
	["tasks.move", boardWrite(checkMove)],

	// Run rows carry the launch argv and prompt, so they are not status.
	["runs.list", runs(onlyFields(["taskId", "limit"]))],
	["runs.get", runs()],
	["runs.entries", runs()],
	["runs.startTask", runs(onlyFields(["taskId"]))],
	["runs.stop", runs(onlyFields(["runId"]))],
]);

/** Reachable by an owner session only. Adding here is the safe default. */
export const OWNER_ONLY_PROCEDURES: ReadonlySet<string> = new Set([
	// The desk home (LEAD-PLAN 3.3): narration, the note and the seen cursor are the owner's.
	"lead.glance",
	// The plan graph: titles, states and the owner's held cards (LEAD-PLAN 3.3).
	"lead.plan",
	// Since you left: the story after the owner's cursor, and the cursor itself (one per project, on the server). Only the owner reads or moves it.
	"lead.since",
	"lead.seen",
	"lead.markSeen",
	// One card, read, and its body: titles, the owner's held cards and the agent's own transcript tail.
	"lead.task",
	"lead.taskBody",
	// Counts of host-recorded events per run and card: the waveform's levels.
	"lead.pulse",
	// What the desk (or every desk) has spent: the ledger's totals, per card and per tool, and the owner's budgets.
	"lead.spend",
	"tasks.ownershipConflicts",
	"tasks.template",
	"tasks.captureQuick",
	"tasks.moveMany",
	"tasks.approve",
	// The checks a task and those under it are held to, and the owner retiring one: only the owner lowers a floor.
	"tasks.heldChecks",
	"tasks.heldCheckHolders",
	"tasks.retireCheck",
	"tasks.stopRequiringPreview",
	"tasks.stopRequiring",
	"tasks.reject",
	"tasks.discard",
	"tasks.promoteReady",
	"tasks.remove",
	"tasks.wipe",
	"tasks.setSpec",
	"tasks.listAttachments",
	"tasks.addAttachment",
	"tasks.removeAttachment",
	"adrs.create",
	"adrs.update",
	"adrs.setStatus",
	"adrs.supersede",
	"adrs.remove",
	"docs.sources",
	"docs.entries",
	"docs.read",
	"docs.search",
	"docs.recent",
	"docs.suggestions",
	"docs.adopt",
	"docs.refresh",
	"boardConfig.templates",
	"boardConfig.get",
	"boardConfig.preview",
	"boardConfig.save",
	"brain.session",
	"brain.turns",
	"brain.decisions",
	"brain.plan",
	"brain.intents",
	"brain.states",
	"brain.overridePreview",
	"brain.override",
	"brain.message",
	"brain.giveDirection",
	"brain.directions",
	"brain.chatThread",
	"brain.chatAsk",
	"brain.chatGiveDirection",
	"brain.resetCircuit",
	"brain.setPaused",
	"brain.resolveDecision",
	"brain.resetActBreaker",
	"brain.read",
	"brain.act",
	"budgets.list",
	"budgets.get",
	"budgets.set",
	"budgets.pauses",
	"budgets.resolvePause",
	"node.get",
	"node.story",
	"fleet.summary",
	"flow.tree",
	"flow.at",
	"flow.live",
	"flow.spans",
	"groups.get",
	"groups.addAttempt",
	"groups.selectWinner",
	"holds.pause",
	"holds.resume",
	"holds.list",
	"runs.pipsByTask",
	"runs.listAll",
	"runs.activity",
	"runs.steps",
	"runs.discard",
	// The owner's word releases what a run holds: nothing but the owner gives it.
	"runs.confirmRemoteGone",
	"runs.endRemoteUnconfirmed",
	"runs.steer",
	"runs.respondApproval",
	"runs.startAction",
	"runs.startPlan",
	"runs.startImport",
	"runs.reroute",
	// It places the owner's own hold on the task; a token's Stop is `runs.stop`.
	"runs.pause",
	"review.bundle",
	"review.page",
	"review.verdicts",
	"review.latestVerdicts",
	"review.activeMerges",
	"review.mergeJob.retry",
	"review.mergeJob.abandon",
	"review.mergeJob.sendToReady",
	"review.comments.list",
	"review.comments.add",
	"review.comments.resolve",
	"review.comments.remove",
	"review.repairBrief",
	"inbox.dismiss",
	"inbox.bringBack",
	"inbox.prune",
	"system.scheduler.set",
	"system.scheduler.all",
	"system.scheduler.setGlobal",
	"system.scheduler.kick",
	"system.scheduler.hold",
	"system.digest",
	// Host paths and install layout: for the owner, never a token or a brain turn.
	"system.doctor",
	"system.notices",
	"system.projects",
	"system.refusedDesks",
	"system.projectDirectory",
	"system.inspectBoardFolder",
	"system.boardTemplates",
	"system.addProject",
	"system.removeProject",
	"projects.summary",
	"hostResources.read",
	"hostResources.detect",
	"hostResources.applyDetected",
	"hostResources.audit",
	"hostResources.createDefinition",
	"hostResources.updateDefinition",
	"hostResources.setDrain",
	"hostResources.setEnabled",
	"hostResources.createBinding",
	"hostResources.updateBinding",
	"hostResources.refresh",
	"hostResources.reconcile",
	"hostResources.forceRelease",
	"hosts.list",
	"hosts.add",
	"hosts.remove",
	"hosts.probe",
	"hosts.publicKey",
	"hosts.scanKeys",
	"clarify.open",
	"clarify.answer",
	"clarify.archiveDraft",
	"clarify.dismiss",
	"files.workspaces",
	"files.listDir",
	"files.readFile",
	"files.gitStatus",
	"files.diffFile",
	"repo.summary",
	"repo.refs",
	"repo.branches",
	"repo.worktrees",
	"repo.commits",
	"repo.commit",
	"repo.diffFile",
	"repo.compare",
	"repo.tree",
	"repo.blob",
	"repo.worktreeChanges",
	"repo.worktreeDiffFile",
	"resources.list",
	"resources.get",
	"resources.register",
	"resources.unregister",
	"resources.forceRelease",
	"runpod.get",
	"runpod.held",
	"runpod.refresh",
	"runpod.updateSafety",
	"runpod.updatePolicy",
	"runpod.setPaused",
	"runpod.cleanup",
	"openrouter.get",
	"openrouter.refresh",
	"settings.get",
	"settings.update",
	"settings.projectChecks",
	"settings.acceptProjectChecks",
	"settings.leadCommands",
	"settings.withdrawLeadCommand",
	"settings.providerHolds.list",
	"settings.providerHolds.clear",
	"settings.providers.catalogue",
	"settings.providers.list",
	"settings.providers.set",
	"settings.providers.remove",
	"triggers.list",
	"triggers.arm",
	"triggers.disarm",
	"triggers.dryRun",
	"triggers.pinPreview",
	"triggers.deliveries",
	"triggers.retry",
	"sessions.open",
	"sessions.list",
	"sessions.get",
	"sessions.start",
	"sessions.resolve",
	"stats.outcomes",
	"stats.reviewers",
	"usage.subscriptions",
	"usage.refresh",
]);

/**
 * A project-bound token with its `project` resolved to the name of the attached
 * desk whose `projectRef` it was issued for. Looked up each time it is read, so
 * an open stream loses the desk the moment that desk is detached, whatever takes
 * its name afterwards.
 */
export function bindTokenPrincipal(
	principal: TokenPrincipal,
	desks: { list(): readonly { name: string; projectRef: string }[] },
): TokenPrincipal {
	if (principal.project === null) return principal;
	const ref = principal.projectRef;
	// Reads through to the credential, never a copy of it: whatever else shrinks
	// while a stream is open is seen too.
	return {
		kind: "token",
		get id() {
			return principal.id;
		},
		get tokenId() {
			return principal.tokenId;
		},
		get name() {
			return principal.name;
		},
		get scopes() {
			return principal.scopes;
		},
		projectRef: ref,
		get project(): string {
			const desk =
				ref === null
					? undefined
					: desks.list().find((d) => d.projectRef === ref);
			return desk?.name ?? UNBOUND_PROJECT;
		},
	};
}

/** Why this token may not make this call, or null when it may. */
export function tokenRefusal(
	principal: TokenPrincipal,
	path: string,
	input: unknown,
): string | null {
	const rule = TOKEN_PROCEDURES.get(path);
	if (!rule) return `'${path}' is not available to API tokens`;
	if (!principal.scopes.includes(rule.scope))
		return `'${path}' needs the ${rule.scope} scope`;
	const fields = isRecord(input) ? input : {};
	if (principal.project !== null && rule.binding !== "stream") {
		if (rule.binding !== "project")
			return `'${path}' spans projects and is not available to a project token`;
		if (fields.project !== principal.project)
			return "the token was not issued for that project";
	}
	return rule.check?.(fields, principal.scopes) ?? null;
}

/**
 * Why `principal` may not have this topic on the live stream, or null. Runs
 * when the topic is set and again on EVERY envelope queued for it, so a topic
 * can never carry another project's data to a project-bound token.
 */
export function topicRefusal(
	principal: Principal,
	topic: { kind: "events" | "usage" | "runOutput"; project?: string },
): string | null {
	if (principal.kind === "owner" || principal.kind === "internal") return null;
	if (principal.kind !== "token")
		return "the live stream is not available here";
	if (topic.kind === "usage")
		return "the usage meters are not available to API tokens";
	const need: TokenScope = topic.kind === "events" ? "board:read" : "runs:act";
	if (!principal.scopes.includes(need))
		return `the ${topic.kind} topic needs the ${need} scope`;
	if (principal.project !== null && principal.project !== topic.project)
		return "the token was not issued for that project";
	return null;
}
