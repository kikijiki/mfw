import type { ProjectDbHandle, ProjectDbTx } from "@mfw/db/client";
import {
	type DecisionKind,
	type DecisionRole,
	decisions,
} from "@mfw/db/schema";
import {
	type Actor,
	currentTokenActor,
	isOwner,
	type PersonStatusActor,
} from "./auth/actor.ts";
import type { Logger } from "./log.ts";

/**
 * The human's half of the audit trail (U4-03). The brain writes one
 * `decisions` row per act call; a person who creates, edits, moves or deletes
 * a task, or starts, stops, steers or answers a run, leaves the same kind of
 * row (`role: "human"`), so "who changed this and why" has one answer whoever
 * did it, and the brain's next digest can see what the owner did.
 *
 * Best-effort by design: the mutation already happened, and an audit write
 * failing must not turn a successful action into an error for the person.
 * The failure is logged.
 */

export type HumanAction =
	| "tasks.create"
	| "settings.acceptProjectChecks"
	| "settings.withdrawLeadCommand"
	| "tasks.capture"
	| "tasks.update"
	| "tasks.move"
	| "tasks.approve"
	| "tasks.retireCheck"
	| "tasks.stopRequiring"
	| "tasks.reject"
	// A merge job cancelled by a person's change (merge-approval.ts).
	| "merge.cancel"
	| "tasks.remove"
	| "runs.start"
	| "runs.stop"
	// The owner's word that an unreachable remote machine is gone.
	| "runs.confirmRemoteGone"
	| "runs.steer"
	| "runs.answer"
	// Overrides of the brain (human-override.ts): written before the effect.
	| "select_winner"
	| "add_attempt"
	| "reroute"
	| "resume"
	| "pause"
	// Levers on the brain (human-override.ts).
	| "override"
	| "brain.message"
	// The owner's answer on a decision card (decision-rights.ts).
	| "brain.approve"
	| "brain.decline";

export interface HumanActionInput {
	/**
	 * Who did it: the caller's actor (`actorOf`), or, deeper in the daemon, the
	 * status actor that was made from it. Required: there is no default.
	 */
	by: Actor | PersonStatusActor;
	action: HumanAction;
	taskId?: string | null;
	runId?: string | null;
	/** Why, when the person said (a move's reason, a steer message). */
	reason?: string | null;
	/** What was asked for: small, structured, never a whole document. */
	input?: Record<string, unknown>;
	/** `override` for a person doing what the brain would have; default `action`. */
	kind?: DecisionKind;
	/** The row's output; default `{ status: "applied" }`. */
	output?: Record<string, unknown>;
}

const MAX_REASON = 2000;

type Row = typeof decisions.$inferInsert;

interface Waiting {
	row: Row;
	written: (id: number | null) => void;
	failed: (err: unknown) => void;
}

/** The rows waiting for each database's next turn at its writer. */
const waiting = new WeakMap<ProjectDbHandle, Waiting[]>();

const insertRow = async (tx: ProjectDbTx, row: Row): Promise<number | null> => {
	const [written] = await tx
		.insert(decisions)
		.values(row)
		.returning({ id: decisions.id });
	return written?.id ?? null;
};

/**
 * Write one audit row through the database's single writer, behind the open
 * transaction: the driver is synchronous, so a write beside one blocks the
 * process until it times out and is lost. Rows that arrive while the writer is
 * busy share its next transaction, in the order they came. A transaction each
 * would double the queue every other call waits in.
 */
function writeRow(handle: ProjectDbHandle, row: Row): Promise<number | null> {
	return new Promise((written, failed) => {
		const item: Waiting = { row, written, failed };
		const queued = waiting.get(handle);
		if (queued) {
			queued.push(item);
			return;
		}
		const batch = [item];
		waiting.set(handle, batch);
		// Once the batch is being written, a later row starts the next one.
		const close = () => {
			if (waiting.get(handle) === batch) waiting.delete(handle);
		};
		handle
			.withTx(async (tx) => {
				close();
				const ids: (number | null)[] = [];
				for (const each of batch) ids.push(await insertRow(tx, each.row));
				return ids;
			})
			.then(
				(ids) => {
					for (const [i, each] of batch.entries()) each.written(ids[i] ?? null);
				},
				async () => {
					close();
					// All were rolled back: each on its own, so one bad row fails alone.
					for (const each of batch) {
						await handle
							.withTx((tx) => insertRow(tx, each.row))
							.then(each.written, each.failed);
					}
				},
			);
	});
}

/** Record one human mutation. Never throws. */
export async function recordHumanAction(
	svc: { handle?: ProjectDbHandle; log?: Logger },
	a: HumanActionInput,
	now: () => number = Date.now,
): Promise<number | null> {
	if (!svc.handle) return null;
	const ts = new Date(now());
	// A token behind this call is the token, whatever the caller passed.
	const token =
		typeof a.by === "object" && a.by.kind === "token"
			? { kind: a.by.kind, id: a.by.id, name: a.by.name }
			: currentTokenActor();
	// `role: human` is read as the owner's word: only the owner gets it.
	const role: DecisionRole =
		!token && (a.by === "human" || isOwner(a.by)) ? "human" : "token";
	try {
		return await writeRow(svc.handle, {
			ts,
			role,
			taskId: a.taskId ?? null,
			subjectRunId: a.runId ?? null,
			model: role,
			status: "ok",
			action: a.action,
			reason: a.reason ? a.reason.slice(0, MAX_REASON) : null,
			input: {
				...(a.input ?? {}),
				...(token ? { principal: { ...token } } : {}),
			},
			output: a.output ?? { status: "applied" },
			durationMs: 0,
			finishedAt: ts,
			kind: a.kind ?? "action",
		});
	} catch (err) {
		svc.log?.warn({ err, action: a.action }, "human action audit write failed");
		return null;
	}
}

/** The task a run belongs to, for the audit row; null when it cannot be told. */
export async function taskOfRun(
	svc: {
		registry?: { get(id: string): Promise<{ taskId: string | null } | null> };
	},
	runId: string,
): Promise<string | null> {
	try {
		return (await svc.registry?.get(runId))?.taskId ?? null;
	} catch {
		return null;
	}
}
