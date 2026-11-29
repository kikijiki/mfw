/**
 * The exact remedy for every dispatch/admission refusal.
 * A refusal is only useful if the operator can act on it, so each code maps to
 * one sentence naming what to change, where, or that nothing needs doing.
 * Derived from the persisted `holdCode`, so no schema change is needed and an
 * old row gains a fix too.
 */

import {
	CODEX_RECORD_SAYS,
	codexLaneBlocked,
} from "./containment/codex-checkout.ts";
import type { PreflightCode } from "./dispatch-preflight.ts";
import type { RemoteRefusalCode } from "./remote-experimental.ts";
import type { Held, HostCapacityHoldReason } from "./resources/host-types.ts";

export interface RefusalFix {
	/** Where the remedy lives: a project setting, a shell command, or a screen. */
	kind: "setting" | "command" | "ui";
	text: string;
}

const list = (ids: readonly string[]) =>
	ids.length > 0 ? ids.map((id) => `'${id}'`).join(", ") : "the resource";

type FixFor = (waitingFor: readonly string[]) => RefusalFix;
const ui =
	(text: (ids: string) => string): FixFor =>
	(waitingFor) => ({
		kind: "ui",
		text: text(list(waitingFor)),
	});

/**
 * Every code a hold, issue or preflight refusal can carry. Typed from the
 * coordinator's own unions, so a new host hold reason without a fix does not
 * compile.
 */
export type RefusalCode =
	| HostCapacityHoldReason
	| Held["reason"]
	| "resource"
	| "owns-overlap"
	| "duplicate"
	| "invalid_amount"
	| "reconciliation"
	| "coordinator"
	| "renewal_uncertain"
	| "reconciliation_uncertain"
	| "project_slot_recovery"
	| "compensation"
	| "route_invalid"
	| "pool_held"
	| RemoteRefusalCode
	| PreflightCode;

export const REFUSAL_FIXES: Record<RefusalCode, FixFor> = {
	// project semaphores and the scheduler's own holds
	capacity: ui(
		(ids) =>
			`Wait for the run holding ${ids} to finish, or raise its max concurrent in Settings → Resources.`,
	),
	resource: ui(
		(ids) =>
			`Wait for the run holding ${ids} to finish, or raise its max concurrent in Settings → Resources.`,
	),
	"owns-overlap": ui(
		(ids) =>
			`Wait for ${ids} to finish, or edit the tasks so their owns globs no longer overlap (or add a depends_on between them).`,
	),
	// requirement validation
	duplicate: ui(
		(ids) =>
			`Edit the task and remove the duplicate ${ids} entry from requires_resources.`,
	),
	definition: ui(
		(ids) =>
			`Register host resource ${ids} (Host Resources page → Detected host resources, or the API: hostResources.createDefinition) and make it available, or remove it from the task's requires_resources.`,
	),
	invalid_amount: ui(
		(ids) =>
			`Edit the amount for ${ids} in the task's requires_resources: omit it or use 1 for a slot, a whole number for an integer quantity, an IEC size such as 8GiB for RAM.`,
	),
	// host coordinator state
	reconciliation: ui(
		() =>
			"Nothing to change: host admission recovery is still running and dispatch resumes when it completes. If it does not, check open incidents on the Host Resources page and restart the server.",
	),
	coordinator: ui(
		() =>
			"Check the host resource store ($MFW_HOME/host) for the error shown on the Host Resources page, then restart the server.",
	),
	fifo: ui(
		(ids) =>
			`Nothing to change: earlier tasks are queued for ${ids} and this one is served in order. To go faster, raise the capacity of ${ids} (API: hostResources.updateDefinition).`,
	),
	generation: ui(
		() =>
			"Nothing to change: host capacity changed during the decision and the next tick retries.",
	),
	observation: ui(
		(ids) =>
			`Wait for a fresh probe of ${ids}; if it stays stale, check the probe error on the Host Resources page.`,
	),
	headroom: ui(
		(ids) =>
			`Free memory on the host, or lower the safetyHeadroom of ${ids} (API: hostResources.updateDefinition).`,
	),
	pool_held: ui(
		(ids) =>
			`${ids} is on hold, so this task waits in its place. The Resources page shows the hold's reason and how to clear it.`,
	),
	operator: ui(
		(ids) =>
			`An operator hold is on ${ids}. Clear it on the Resources page when the resource should take work again.`,
	),
	auth: ui(
		(ids) =>
			`Log the account behind ${ids} in again with the vendor's own login, then clear the hold in Settings → Routing.`,
	),
	rate_limit: ui(
		(ids) =>
			`Nothing to change: ${ids} is rate limited and this task resumes in its place when the limit resets.`,
	),
	budget: ui(
		(ids) =>
			`The budget for ${ids} is used up. Wait for its window to reset, or raise the limit on the Budgets page.`,
	),
	disabled: ui(
		(ids) => `Make host resource ${ids} available on the Host Resources page.`,
	),
	draining: ui(
		(ids) =>
			`Click "Allow new work" for host resource ${ids} on the Host Resources page.`,
	),
	"dynamic-unprovisioned": ui(
		(ids) =>
			`Redefine host resource ${ids} as static with an explicit capacity (API: hostResources.updateDefinition).`,
	),
	"invalid-definition": ui(
		(ids) =>
			`Fix the definition of host resource ${ids} (API: hostResources.updateDefinition); the Host Resources page shows the problem.`,
	),
	"quota-exhausted": ui(
		(ids) =>
			`Wait for runs holding ${ids} to finish, or raise its capacity (API: hostResources.updateDefinition).`,
	),
	"observation-missing": ui(
		(ids) =>
			`Wait for the first probe of ${ids}; if none arrives, check the probe on the Host Resources page.`,
	),
	"observation-ambiguous": ui(
		(ids) =>
			`Check the probe of ${ids} on the Host Resources page: it matched more than one device.`,
	),
	"observation-not-current-process": ui(
		() =>
			"Nothing to change: the probe predates this daemon process and the next probe replaces it.",
	),
	"observation-not-current-kernel": ui(
		() =>
			"Nothing to change: the probe predates the last reboot and the next probe replaces it.",
	),
	"observation-stale": ui(
		(ids) =>
			`Wait for a fresh probe of ${ids}; if it stays stale, check the probe error on the Host Resources page.`,
	),
	"observation-failed": ui(
		(ids) =>
			`Fix the probe of ${ids}: its error is shown on the Host Resources page.`,
	),
	"observation-inconsistent": ui(
		(ids) =>
			`Check the probe of ${ids} on the Host Resources page: its readings contradict each other.`,
	),
	"cpu-pressure": ui(
		() =>
			"Wait for host CPU pressure to fall, or raise cpuPressure.maxBusyFraction / maxRunnableProcesses on the CPU resource (API: hostResources.updateDefinition).",
	),
	"external-occupancy": ui(
		(ids) =>
			`Stop the process outside mfw that is using ${ids} (it is listed on the Host Resources page); mfw never signals it.`,
	),
	"unknown-occupancy": ui(
		(ids) =>
			`Identify and stop whatever is using ${ids} (see the Host Resources page); mfw never signals processes it does not own.`,
	),
	"headroom-exhausted": ui(
		(ids) =>
			`Free memory on the host, wait for running tasks to finish, or lower the safetyHeadroom of ${ids} (API: hostResources.updateDefinition).`,
	),
	// dispatch preflight (dispatch-preflight.ts); waitingFor carries the subject
	integration_branch_missing: (waitingFor) => ({
		kind: "setting",
		text: `Create the integration branch (git branch ${waitingFor[0] ?? "<branch>"} <commit>), or set integrationBranch in this project's entry in $MFW_HOME/config.json to a branch that exists.`,
	}),
	workspace_exists: (waitingFor) => ({
		kind: "command",
		text: `A run clone is already at ${waitingFor[0] ?? "the workspace path"}. Inspect it; if it holds nothing you need, delete that directory and retry.`,
	}),
	sandbox_unavailable: (waitingFor) => ({
		kind: "command",
		text: `${waitingFor[0] ? `${waitingFor[0]}. ` : ""}Every run needs bubblewrap (bwrap) and a systemd user manager, and is refused without that sandbox: install bwrap and enable the user manager.`,
	}),
	sandbox_probe_failed: (waitingFor) => ({
		kind: "command",
		text: `The sandbox probe failed (${waitingFor[0] ?? "no detail"}). Check that bwrap can create user namespaces on this host (AppArmor or sysctl kernel.unprivileged_userns_clone), then retry; autonomous runs stay refused until the probe passes.`,
	}),
	env_not_approved: (waitingFor) => ({
		kind: "command",
		text: `${waitingFor[0] ?? "The project's dev environment is not approved."} The environment runs only at a commit you approved, inside its own sandbox; runs of this project start once you allow it.`,
	}),
	env_unavailable: (waitingFor) => ({
		kind: "command",
		text: `${waitingFor[0] ?? "The approved dev environment could not be prepared."} Fix the environment at a new commit and allow that commit, or run \`mfw env build <project>\` to retry and see the whole log.`,
	}),
	sandbox_role_unavailable: (waitingFor) => ({
		kind: "setting",
		text: `${waitingFor[0] ?? "This"} runs have no sandbox role, so they cannot start in a sandbox. This is a bug in mfw or a run kind from a newer version: update mfw. The run stays refused until then.`,
	}),
	memory_floor: (waitingFor) => ({
		kind: "setting",
		text: `Free memory on the host (${waitingFor.join(", ")}), or lower minFreeMemoryMb in this project's entry in $MFW_HOME/config.json (0 turns the check off).`,
	}),
	provider_held: (waitingFor) => ({
		kind: "setting",
		text: `Nothing to change: ${waitingFor[0] ?? "the provider"} is held (a rate limit, or a failed login: Settings → Routing shows which; a failed login needs the fleet account logged in again) and dispatch resumes when the hold expires or is cleared. To keep working meanwhile, add a fallback for this tier in Settings → Routing, unpin the task's provider, or clear the hold in Settings → Routing.`,
	}),
	budget_exhausted: (waitingFor) => ({
		kind: "setting",
		text: `Raise the budget for ${waitingFor[0] ?? "the resource"} in Settings → Budgets, or wait for its window to reset; tasks that do not use it keep running.`,
	}),
	codex_login_busy: (waitingFor) => ({
		kind: "ui",
		text:
			waitingFor[0] === CODEX_RECORD_SAYS
				? "mfw's record of who has the codex login is damaged, and only you can fix it: a note on the desk and `mfw agents status codex` say how. A start your lead asked for is tried again by itself after that; one you made yourself, make again."
				: codexLaneBlocked(waitingFor[0])
					? "mfw cannot give the codex login out, and only you can fix what stops it: a note on the desk and `mfw agents status codex` say how. A start your lead asked for is tried again by itself after that; one you made yourself, make again."
					: `Nothing to change: the codex login is taken (${waitingFor[0] ?? "another Codex agent has it"}). A start your lead asked for is tried again by itself; one you made yourself, make again once that has ended. To run Codex agents side by side they need an API key: if yours is one that mfw moved or did not see signed in, sign in again with \`mfw agents login codex\`.`,
	}),
	task_paused: ui(
		(ids) =>
			`Nothing to change: you paused ${ids}. Resume it when you want it started.`,
	),
	route_invalid: ui(
		(ids) =>
			`Edit task ${ids}: set its provider to claude-cli, codex-cli or an endpoint defined in Settings → Routing (or clear it), and give an endpoint without a default model a model.`,
	),
	// experimental remote targets (remote-experimental.ts)
	remote_target_disabled: () => ({
		kind: "setting",
		text: "Remote targets (ssh, runpod) are experimental and off by default. Set MFW_EXPERIMENTAL_REMOTE=1 for the server to enable them, or use execution_target: local.",
	}),
	remote_autonomy_unsupported: () => ({
		kind: "setting",
		text: "Remote targets cannot run autonomously until they reach sandbox-profile parity. Set approvalMode to interactive for this project, or use execution_target: local.",
	}),
	// issues set on an existing admission
	renewal_uncertain: ui(
		() =>
			"Nothing to change: the next lease renewal retries; if it persists, check host incidents on the Host Resources page.",
	),
	reconciliation_uncertain: ui(
		() =>
			"Nothing to change: the next reconcile retries; if it persists, restart the server.",
	),
	project_slot_recovery: ui(
		() =>
			"Nothing to change: project slot recovery retries on its own; if it persists, restart the server.",
	),
	compensation: ui(
		() =>
			"Nothing to change: the release is retried each tick; if it persists, check the server log for the failing step and restart the server.",
	),
};

/** For a start that was refused over a codex login nobody has any more. */
export const LOGIN_FREE_FIX: RefusalFix = {
	kind: "ui",
	text: "Nothing to change: nobody has the codex login now. A start your lead asked for is tried again by itself; one you made yourself, make again.",
};

/** A run that has the codex login: what a start refused for it is told. */
export interface LoginRun {
	runId: string;
	/** True: only processes of it that outlived it have the login. */
	leftover: boolean;
	/** True: mfw signals nothing now, for it cannot record that it would. */
	unrecorded: boolean;
}

/** The codex login as it stands, for the note of a start refused over it. */
export interface LoginNow {
	/** Who keeps it, in the host's words ("a review has it"); null when nobody. */
	says: string | null;
	/** The run that has it; null when no run does, or one has only claimed it. */
	run: LoginRun | null;
}

/**
 * A run id as mfw makes those that can hold the login: a ULID, or a reviewer's
 * `review-` before one or before a UUID. Nothing else goes into mfw's own
 * words: letters, underscores and hyphens alone could read as a sentence.
 */
const PLAIN_RUN_ID =
	/^(?:(?:review-)?[0-7][0-9A-HJKMNP-TV-Z]{25}|review-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/** After what the owner may have to do, since a note cuts a long remedy. */
const MADE_AGAIN =
	"A start your lead asked for is tried again by itself; make your own again.";

/** What a run left running: mfw's to end, unless it can signal nothing. */
const leftoverFix = (who: string, unrecorded: boolean): string =>
	unrecorded
		? `${who} left processes with the codex login, and mfw signals nothing now: it cannot write agents-state/fleet/codex.kills.json. Fix that, or end them (\`mfw agents status codex\` lists them). ${MADE_AGAIN}`
		: `${who} left processes that still have the codex login (\`mfw agents status codex\` shows which). mfw tries to end them; if they stay, end them yourself on the machine mfw runs on. ${MADE_AGAIN}`;

/**
 * The fix for a start refused because a run has the codex login. It never says
 * there is nothing to change: the run may be one only the owner can end.
 * `unwatched`: this desk knows the run as its own, and nothing watches it.
 */
export function codexLoginRunFix(
	run: LoginRun,
	unwatched: boolean,
): RefusalFix {
	// Shown as mfw's own words, so only an id of mfw's own shape is in them.
	const who = PLAIN_RUN_ID.test(run.runId)
		? `Run ${run.runId}`
		: "A run (its id is not a plain one)";
	const text = run.leftover
		? leftoverFix(who, run.unrecorded)
		: unwatched
			? `${who} still has the codex login and mfw no longer watches it, so only you can free it: end what is left of it on the machine mfw runs on. \`mfw agents status codex\` shows who has it. ${MADE_AGAIN}`
			: `${who} has the codex login (\`mfw agents status codex\` shows who has it). While it works, wait for it. If nothing runs it any more, end what is left of it on the machine mfw runs on. ${MADE_AGAIN}`;
	return { kind: "command", text };
}

/** The fix for a refusal code; never empty, even for a code added later. */
export function refusalFix(
	code: string | null | undefined,
	waitingFor: readonly string[] = [],
): RefusalFix {
	const fix =
		code && Object.hasOwn(REFUSAL_FIXES, code)
			? REFUSAL_FIXES[code as RefusalCode]
			: undefined;
	if (fix) return fix(waitingFor);
	return {
		kind: "ui",
		text: `Open the task's admission details on the Host Resources page${code ? ` (code ${code})` : ""} and resolve what it is waiting for: ${list(waitingFor)}.`,
	};
}
