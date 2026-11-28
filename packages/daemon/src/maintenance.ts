import { createHash, randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import type { ProjectDbHandle } from "@mfw/db/client";
import { appendEvent, type EventBus } from "@mfw/db/eventlog";
import { engineKv, events as eventRows } from "@mfw/db/schema";
import { eq } from "drizzle-orm";
import { stableJson } from "./check-policy.ts";
import { type Check, checkKey, planOf } from "./checks-baseline.ts";
import {
	forgetRetiredProofs,
	landedChecks,
	projectCheckSet,
	provenAt,
	readProofs,
	taskCheckSet,
} from "./checks-on-main.ts";
import { runEventsPath } from "./containment/run-dir.ts";
import { git } from "./git.ts";
import { eachIsolated } from "./isolated.ts";
import { type ProjectChecks, revealHidden } from "./landing-checks.ts";
import { branchPhrase } from "./lead/plain-errors.ts";
import type { Logger } from "./log.ts";
import { loadReopenPolicies, reopenDefinitionHash } from "./reopen-policy.ts";
import { checkLines } from "./run-checks.ts";
import { CLAIM_HOLDING_RUN_STATES, type RunRegistry } from "./run-registry.ts";
import {
	createCheckClones,
	createRunWorkspace,
} from "./run-workspace/factory.ts";
import type { VerifierClones } from "./run-workspace/verifier-clone.ts";
import type { RaiseInput } from "./session.ts";
import type { TaskService } from "./task-service.ts";
import type { VerificationPlan } from "./tasks/types.ts";
import { summarizeTranscript } from "./transcript-summary.ts";
import {
	describeVerificationEnvironment,
	type VerificationResult,
	type VerifyOptions,
	verifyInClone,
} from "./verifier.ts";

/**
 * Periodic housekeeping, driven by the scheduler's maintenance hook.
 *
 * The regression sweep is the only thing that sets and clears `main_red`, the
 * breaker the merge queue respects. Its checks run in a disposable clone of
 * the integration tip, in the `merge-verify` sandbox role, never in the primary
 * checkout or on the host.
 */

/** Input to the brain's second opinion on a sweep failure the deterministic classifiers could not place (see `Maintenance.diagnoseVerdict`). */
export interface DiagnoseCtx {
	taskId: string | null;
	check: string;
	outputTail: string;
	exitCode: number | null;
	environment: string;
	/** Whether the same check passes at the last known-green sha; null with no green baseline. */
	passesAtGreenSha: boolean | null;
}

export interface DiagnoseResult {
	status: "ok" | "failed";
	verdict?: "regression" | "environment" | "flaky";
	reason?: string;
}

/** The slice of the brain `Maintenance` needs (`diagnose` only), separate from `BrainPort`. */
export interface DiagnosePort {
	enabled: boolean;
	diagnose(ctx: DiagnoseCtx): Promise<DiagnoseResult>;
}

export interface MaintenanceDeps {
	handle: ProjectDbHandle;
	bus: EventBus;
	tasks: TaskService;
	registry: RunRegistry;
	log: Logger;
	projectRoot: string;
	integrationBranch: string;
	mfwHome?: string;
	/** Whether self-repair is on, read live; absent = off. */
	selfRepair?: () => boolean;
	/** Renewal window applied to a live run's lease during a groom pass. */
	leaseMs?: number;
	now?: () => number;
	/** Late-bound to the scheduler's `status().playing` (project and global); command reopening only runs while playing. Absent always dispatches. */
	dispatching?: () => Promise<boolean>;
	/** Advisory second opinion for a sweep failure neither `result.crashed` nor `isInfrastructural` placed. Absent or `enabled: false` treats it as a regression. */
	diagnose?: DiagnosePort;
	/** Raises a pre-loaded human session when a regression crosses `ESCALATE_AFTER_SWEEPS`. Absent skips it; `main_red` is unaffected. */
	sessions?: { raise(input: RaiseInput): Promise<unknown> };
	/** Starts a first-class recovery run. The referenced task remains done. */
	startRepair?: (
		taskId: string,
		incidentId: string,
		detail: string,
	) => Promise<{ runId: string } | null>;
	/**
	 * Which terminal run directories gc keeps (`maintenance.runRetention`): any
	 * run that finished within `days`, plus the newest `keep` regardless of age.
	 * Defaults: 30 days, 200 runs.
	 */
	runRetention?: { days?: number; keep?: number };
}

export interface SweepResult {
	/** Tasks swept. */
	checked: number;
	/** Tasks whose own landing ran a check that has now regressed. */
	broken: string[];
	/** Keys of failing checks the branch has never passed: nobody is blamed. */
	unmet: string[];
	/** Tasks with a check that failed for reasons of the machine or the check, not of the code; does not gate `main_red`. */
	infra: string[];
	mainRed: boolean;
	/** Survived `ESCALATE_AFTER_SWEEPS` sweeps: self-repair stops being admitted and a human is needed (see `setMainRed`). */
	escalated: boolean;
}

/** A check some swept task is held to, and which of them are. */
export interface HeldCheck {
	check: Check;
	project: boolean;
	holders: string[];
}

/** A tracked, still-unresolved regression: keyed by check in `sweep_regressions`. */
type TrackedRegression = HeldCheck & {
	/** The holders whose own landing ran this check. */
	carriers: string[];
	since: number;
	attempts: number;
	lastCheckedAt: number;
	detail: string;
};

type Regressions = Record<string, TrackedRegression>;

const REGRESSIONS_KEY = "sweep_regressions";

/** Failing checks the branch has never passed (`engine_kv`). */
export const UNMET_KEY = "sweep_unmet";

export type UnmetChecks = {
	since: number;
	keys: string[];
	checks: HeldCheck[];
	/** The task filed to make the branch pass them, if one was. */
	fixTaskId?: string;
};

export async function readUnmet(
	db: ProjectDbHandle["db"],
): Promise<UnmetChecks | null> {
	const [row] = await db
		.select()
		.from(engineKv)
		.where(eq(engineKv.key, UNMET_KEY));
	const v = row?.value as Partial<UnmetChecks> | undefined;
	return v && Array.isArray(v.checks) && Array.isArray(v.keys)
		? (v as UnmetChecks)
		: null;
}

/** What can be run on a shared tip: there is no base to differ from. */
const runnableOnTip = (checks: readonly Check[]): Check[] =>
	checks.filter((c) => !("diff_against_base" in c));

/** Sweeps a regression survives before self-repair is disabled and a human is asked. Exported so `InboxService` uses the same threshold for persistent infra failures. */
export const ESCALATE_AFTER_SWEEPS = 3;

/** gc keeps the newest N terminal run directories, and any younger than D days. */
export const DEFAULT_RUN_KEEP = 200;
export const DEFAULT_RUN_RETENTION_DAYS = 30;

/** Persisted infra alarm; `engineKv` value for `sweep_infra` and `verify_infra`. */
export interface InfraState {
	active: boolean;
	since: number;
	attempts: number;
	taskIds: string[];
	detail: string;
}

/**
 * Read-modify-write a persisted infra alarm at `key`: non-empty `taskIds` bumps
 * `attempts` and dates `since`; empty clears it. Shared by the sweep
 * (`sweep_infra`) and finalize-time verify (`verify_infra`) so both count toward
 * one threshold (`ESCALATE_AFTER_SWEEPS`). Not sticky: it clears itself.
 */
export async function updateInfraState(
	deps: { handle: ProjectDbHandle; bus: EventBus; now: () => number },
	key: string,
	taskIds: string[],
	detail: string,
	buildEvent: (value: InfraState) => Parameters<typeof appendEvent>[1],
): Promise<InfraState> {
	const [row] = await deps.handle.db
		.select()
		.from(engineKv)
		.where(eq(engineKv.key, key));
	const prev = row?.value as Partial<InfraState> | undefined;
	const active = taskIds.length > 0;
	const value: InfraState = active
		? {
				active: true,
				since: prev?.active ? (prev.since ?? deps.now()) : deps.now(),
				attempts: (prev?.active ? (prev.attempts ?? 0) : 0) + 1,
				taskIds,
				detail,
			}
		: { active: false, since: 0, attempts: 0, taskIds: [], detail: "" };
	const stored = await deps.handle.withTx(async (tx) => {
		const record: Record<string, unknown> = { ...value };
		await tx
			.insert(engineKv)
			.values({ key, value: record, updatedAt: new Date() })
			.onConflictDoUpdate({
				target: engineKv.key,
				set: { value: record, updatedAt: new Date() },
			});
		if (!active) return null;
		return appendEvent(tx, buildEvent(value));
	});
	if (stored) deps.bus.publish([stored]);
	return value;
}

export interface GroomResult {
	staleClaimsReleased: number;
	promoted: string[];
}

export interface ReopenResult {
	/** Tasks whose commands ran this pass. */
	checked: string[];
	reopened: string[];
}

/**
 * How often one task's `reopen_when` commands may run. A parked task can wait
 * for days, and its command (a test suite, a probe of an external service)
 * is not free, so it is sampled rather than polled every tick.
 */
export const REOPEN_CHECK_INTERVAL_MS = 10 * 60_000;

export interface GcResult {
	runDirsPruned: number;
	workspacesRemoved: number;
}

export class Maintenance {
	private readonly now: () => number;

	private readonly leaseMs: number;

	private reopening = false;

	constructor(private readonly deps: MaintenanceDeps) {
		this.now = deps.now ?? (() => Date.now());
		this.leaseMs = deps.leaseMs ?? 15 * 60_000;
	}

	/**
	 * Re-run the checks of done tasks against the current integration branch.
	 *
	 * - What runs is what a landing without a click would run NOW: the saved
	 *   checks and the accepted ones, read at each sweep (`checks-on-main.ts`).
	 *   A check the owner retired is gone from both and is run by nothing.
	 * - A check mfw has seen pass on the branch and that now fails is a possible
	 *   regression: it is corroborated against the commit where it last passed,
	 *   and if it passes there, main goes red.
	 * - A check never seen passing is new, or changed. No landing is
	 *   responsible: main is not made red by it and no task is blamed. The owner
	 *   gets one note, and with self-repair on, one task is filed to make the
	 *   branch pass it. Every landing runs it all the same
	 *   (`automatic-landing.ts`).
	 * - A task is listed as broken only for a check its own landing ran. A cause
	 *   is named only when exactly one merge came after the commit where the
	 *   check last passed.
	 * - Only tasks with a completed run of their own are swept: import-filed done
	 *   tasks were never verified, and their invented checks would falsely redden
	 *   main.
	 * - Unresolved regressions are tracked by check in `sweep_regressions` and
	 *   re-verified every sweep for as long as the check is still held.
	 * - `diff_against_base` is not run: on the shared tip it is structurally
	 *   false.
	 */
	async regressionSweep(
		limit = 25,
		signal?: AbortSignal,
	): Promise<SweepResult> {
		if (signal?.aborted) throw new Error("regression sweep preempted");
		const done = await this.deps.tasks.list("done");
		const verifiedHere = new Set(
			(await this.deps.registry.list({ states: ["completed"] }))
				.map((r) => r.taskId)
				.filter((id): id is string => !!id),
		);
		const regressions = await this.getRegressions();
		// The saved checks, now. Unreadable, nothing can be told: nobody is
		// blamed and main stays as it is.
		let saved: ProjectChecks;
		try {
			saved = await this.deps.tasks.savedProjectChecks();
		} catch (err) {
			this.deps.log.warn({ err }, "sweep skipped: saved checks unreadable");
			return this.sweepSkipped(
				regressions,
				done.map((t) => t.id).filter((id) => verifiedHere.has(id)),
				"the project's saved checks could not be read; no task was checked " +
					"or blamed",
			);
		}
		const project = await projectCheckSet(this.deps.handle.db, saved);
		await forgetRetiredProofs(this.deps.handle, project);
		const heldBy = (taskId: string, plan: VerificationPlan | null) =>
			taskCheckSet(this.deps.handle.db, project, taskId, plan);

		// The tasks swept this pass, and what each is held to.
		const sampled = new Map<string, Check[]>();
		for (const t of done.filter((t) => verifiedHere.has(t.id))) {
			const checks = await heldBy(t.id, t.verification);
			if (checks.length > 0) sampled.set(t.id, checks);
		}
		for (const id of [...sampled.keys()].slice(0, -limit)) sampled.delete(id);
		// Tracked regressions whose tasks are not in this sample are looked at
		// anyway; a task since deleted holds nothing.
		for (const tracked of Object.values(regressions)) {
			for (const id of tracked.holders) {
				if (sampled.has(id)) continue;
				const t = await this.deps.tasks.get(id);
				if (t) sampled.set(id, await heldBy(id, t.verification));
			}
		}

		const held = new Map<string, HeldCheck>();
		const shared = new Set(project.map(checkKey));
		for (const [taskId, checks] of sampled) {
			for (const check of runnableOnTip(checks)) {
				const key = checkKey(check);
				const entry = held.get(key) ?? {
					check,
					project: shared.has(key),
					holders: [],
				};
				entry.holders.push(taskId);
				held.set(key, entry);
			}
		}
		// A tracked check nobody holds any more was retired.
		for (const key of Object.keys(regressions))
			if (!held.has(key)) delete regressions[key];

		if (held.size === 0) {
			await this.setRegressions({});
			await this.setUnmet([]);
			await this.setMainRed(false);
			await this.setInfraState([]);
			return {
				checked: sampled.size,
				broken: [],
				unmet: [],
				infra: [],
				mainRed: false,
				escalated: false,
			};
		}

		// Merged code is still candidate-written, so it never runs on the host.
		const clones = createCheckClones(this.deps.projectRoot);
		const tip = await git(
			[
				"rev-parse",
				"--verify",
				"-q",
				`${this.deps.integrationBranch}^{commit}`,
			],
			this.deps.projectRoot,
		);
		if (!clones?.checkRunner || tip.exitCode !== 0) {
			this.deps.log.warn(
				"regression sweep skipped: no verifier sandbox or tip",
			);
			return this.sweepSkipped(
				regressions,
				[...sampled.keys()],
				"the sweep has no verifier sandbox or integration tip to check; " +
					`no task was checked or blamed, and ${branchPhrase(this.deps.integrationBranch)} was not newly gated`,
			);
		}

		const infra = new Set<string>();
		const unmet: HeldCheck[] = [];
		const passed: Check[] = [];
		// Failing result of each regression this pass, so an escalation can quote the check's tail.
		const failures = new Map<string, VerificationResult>();
		const proofs = await readProofs(this.deps.handle.db);
		const tipSha = tip.stdout.trim();
		const opts: VerifyOptions = {
			...(saved.checkPrefix ? { checkPrefix: saved.checkPrefix } : {}),
			// A sweep must not be held up by one pathological check.
			defaultTimeoutMs: 5 * 60_000,
			signal,
			sandbox: { run: clones.checkRunner, role: "merge-verify" },
		};

		// Each check runs once at the tip, however many tasks are held to it.
		for (const [key, entry] of held) {
			if (signal?.aborted) throw new Error("regression sweep preempted");
			const plan: VerificationPlan = {
				verifier: "deterministic",
				checks: [entry.check],
			};
			const result = await this.checkInClone(
				clones,
				tipSha,
				plan,
				tipSha,
				opts,
			);
			if (result.passed) {
				passed.push(entry.check);
				delete regressions[key];
				continue;
			}
			// Any verdict that is not a regression also clears a tracked one, so a
			// check that can never pass the sweep cannot latch main red.
			const infrastructure = (why: string) => {
				for (const id of entry.holders) infra.add(id);
				delete regressions[key];
				this.deps.log.warn({ tasks: entry.holders }, why);
			};
			// A signal death (SIGILL, SIGSEGV, OOM kill...) means the verifier
			// died. Classified at the point of failure since a rerun at another
			// commit would not reliably reproduce it.
			if (result.crashed) {
				infrastructure(
					"sweep check was killed by a signal; treating this as an " +
						"infrastructure problem, not a regression",
				);
				continue;
			}
			if (result.checks.every((c) => c.ok || c.classification === "timeout")) {
				infrastructure(
					"sweep check timed out; treating this as an infrastructure problem, not asking the brain",
				);
				continue;
			}
			const proof = proofs[key];
			if (!proof) {
				unmet.push(entry);
				delete regressions[key];
				continue;
			}
			if (await this.isInfrastructural(clones, plan, proof.sha, tipSha, opts)) {
				infrastructure(
					"sweep check failed, but also fails at the commit where it last " +
						"passed; treating this as an infrastructure problem, not a regression",
				);
				continue;
			}
			// Corroboration cannot tell a flake from a regression, so ask the
			// brain (advisory; deterministic verdicts above are never asked).
			const verdict = await this.diagnoseVerdict(
				entry.holders[0] as string,
				result,
				opts,
			);
			if (verdict !== "regression") {
				infrastructure(
					`sweep check failed, but the brain diagnosed it as ${
						verdict === "flaky"
							? "flaky, not a regression"
							: "an environment problem, not a regression"
					}`,
				);
				continue;
			}
			const carriers = new Set(regressions[key]?.carriers ?? []);
			for (const id of entry.holders)
				if ((await landedChecks(this.deps.handle.db, id)).has(key))
					carriers.add(id);
			failures.set(key, result);
			regressions[key] = {
				...entry,
				carriers: [...carriers],
				since: regressions[key]?.since ?? this.now(),
				attempts: (regressions[key]?.attempts ?? 0) + 1,
				lastCheckedAt: this.now(),
				detail: result.checks
					.filter((c) => !c.ok)
					.map((c) => c.check)
					.join(", "),
			};
			// A failed shared check is an incident against the tip, not proof any
			// task caused it. Never move completed cards backwards from a sweep.
		}

		await provenAt(this.deps.handle, tipSha, passed, project);
		// Retired while the checks ran: nothing is made of it.
		const stillHeld = await this.heldNow();
		for (const [key, entry] of Object.entries(regressions))
			if (!(await stillHeld(key, entry.holders))) delete regressions[key];
		const unheld: HeldCheck[] = [];
		for (const entry of unmet)
			if (await stillHeld(checkKey(entry.check), entry.holders))
				unheld.push(entry);

		await this.setRegressions(regressions);
		await this.setInfraState([...infra]);
		await this.setUnmet(unheld);

		// Earliest unresolved regression (deterministic).
		const entries = Object.entries(regressions).sort(
			(a, b) => a[1].since - b[1].since,
		);
		const [first] = entries;
		const brokenIds = [...new Set(entries.flatMap(([, e]) => e.carriers))];
		const greenSha = first ? proofs[first[0]]?.sha : undefined;
		const causeTaskId = greenSha
			? await this.unambiguousCauseTask(greenSha, tipSha)
			: undefined;
		const escalated = (first?.[1].attempts ?? 0) >= ESCALATE_AFTER_SWEEPS;

		if (escalated && first) {
			await this.raiseMainRedSession(
				causeTaskId,
				first[1],
				failures.get(first[0]),
				greenSha,
			);
		}
		await this.setMainRed(entries.length > 0, causeTaskId, escalated);
		if (causeTaskId && !escalated && this.deps.startRepair) {
			const state = await this.mainRedState();
			if (!state.repairRunId) {
				const incidentId = `regression-${first?.[1].since ?? this.now()}`;
				const repair = await this.deps.startRepair(
					causeTaskId,
					incidentId,
					first?.[1].detail ?? "verification failed",
				);
				if (repair) await this.setRepairRun(repair.runId, incidentId);
			}
		}
		return {
			checked: sampled.size,
			broken: brokenIds,
			unmet: unheld.map((e) => checkKey(e.check)),
			infra: [...infra],
			mainRed: entries.length > 0,
			escalated,
		};
	}

	private async sweepSkipped(
		regressions: Regressions,
		affected: string[],
		why: string,
	): Promise<SweepResult> {
		await this.setInfraState(affected, why);
		const red = await this.mainRedState();
		return {
			checked: 0,
			broken: [
				...new Set(Object.values(regressions).flatMap((r) => r.carriers)),
			],
			unmet: [],
			infra: affected,
			mainRed: red.red,
			escalated: red.escalated,
		};
	}

	/** Whether a check is still one the project or one of these tasks is held to. */
	private async heldNow(): Promise<
		(key: string, holders: readonly string[]) => Promise<boolean>
	> {
		const db = this.deps.handle.db;
		const project = await projectCheckSet(
			db,
			await this.deps.tasks.savedProjectChecks(),
		);
		return async (key, holders) => {
			for (const id of holders) {
				const task = await this.deps.tasks.get(id);
				if (!task) continue;
				const checks = await taskCheckSet(db, project, id, task.verification);
				if (checks.some((c) => checkKey(c) === key)) return true;
			}
			return false;
		};
	}

	/**
	 * The project's checks changed. What only a retired check was holding is let
	 * go now, not at the next sweep: its note, and a red main.
	 */
	async releaseRetiredChecks(): Promise<void> {
		const stillHeld = await this.heldNow();
		const regressions = await this.getRegressions();
		let dropped = 0;
		for (const [key, entry] of Object.entries(regressions)) {
			if (await stillHeld(key, entry.holders)) continue;
			delete regressions[key];
			dropped++;
		}
		const unmet = await readUnmet(this.deps.handle.db);
		if (unmet) {
			const kept: HeldCheck[] = [];
			for (const entry of unmet.checks)
				if (await stillHeld(checkKey(entry.check), entry.holders))
					kept.push(entry);
			if (kept.length < unmet.checks.length) await this.setUnmet(kept, false);
		}
		if (dropped === 0) return;
		await this.setRegressions(regressions);
		if (Object.keys(regressions).length === 0) await this.setMainRed(false);
	}

	/**
	 * The one note about checks the branch has never passed. With self-repair on,
	 * one ordinary task is filed to make it pass them, and no second one while
	 * the first is open, or for the same checks. It carries them, so its work
	 * lands only if they pass.
	 */
	private async setUnmet(checks: HeldCheck[], mayFile = true): Promise<void> {
		const before = await readUnmet(this.deps.handle.db);
		if (checks.length === 0) {
			if (before)
				await this.deps.handle.withTx((tx) =>
					tx.delete(engineKv).where(eq(engineKv.key, UNMET_KEY)),
				);
			return;
		}
		const keys = checks.map((c) => checkKey(c.check)).sort();
		const same = stableJson(before?.keys) === stableJson(keys);
		let fixTaskId = before?.fixTaskId;
		if (mayFile && !same && this.deps.selfRepair?.()) {
			const open = fixTaskId ? await this.deps.tasks.get(fixTaskId) : null;
			if (!open || open.status === "done" || open.status === "archived")
				fixTaskId = await this.fileFixTask(checks, keys);
		}
		await this.putKv(UNMET_KEY, {
			since: same ? (before?.since ?? this.now()) : this.now(),
			keys,
			checks,
			...(fixTaskId ? { fixTaskId } : {}),
		} satisfies UnmetChecks);
	}

	private async fileFixTask(
		checks: HeldCheck[],
		keys: string[],
	): Promise<string> {
		const branch = this.deps.integrationBranch;
		const plan = planOf(checks.map((c) => c.check)) as VerificationPlan;
		const lines = checkLines({ plan, prefix: null }).map(
			(l) => `    ${revealHidden(l.value).replaceAll("\n", "\n    ")}`,
		);
		const task = await this.deps.tasks.create(
			{
				title: "Make the integration branch pass a new check",
				body: [
					`This check does not pass on \`${branch}\`, and mfw has never seen it pass there:`,
					"",
					...lines,
					"",
					"No landed task is responsible. Change the project so that the check passes. Do not change or remove the check.",
				].join("\n"),
				status: "ready",
				verification: plan,
				createdBy: `new-check:${createHash("sha256").update(keys.join("\n")).digest("hex").slice(0, 24)}`,
			},
			{ by: "unnamed" },
		);
		return task.id;
	}

	/**
	 * Whether a failing check also fails at the commit where it last passed (so
	 * it is infra, not a regression).
	 *
	 * If that commit is the current tip the code is unchanged, so the failure
	 * cannot be a code regression and no second run is needed. Otherwise re-run in
	 * a fresh clone of it. If the commit no longer exists, the failure is trusted.
	 *
	 * `!corroboration.passed` also treats a signal death there as
	 * infrastructural: the tip run was already ruled not-a-crash, so this is a
	 * second unknown-cause failure.
	 */
	private async isInfrastructural(
		clones: VerifierClones,
		plan: VerificationPlan,
		green: string,
		tipSha: string,
		opts: VerifyOptions,
	): Promise<boolean> {
		if (green === tipSha) return true;
		const known = await git(
			["rev-parse", "--verify", "-q", `${green}^{commit}`],
			this.deps.projectRoot,
		);
		if (known.exitCode !== 0) return false;
		const corroboration = await this.checkInClone(
			clones,
			green,
			plan,
			green,
			opts,
		);
		return !corroboration.passed;
	}

	/**
	 * One verification of a commit in a fresh clone, in the `merge-verify` role.
	 * A clone that cannot be made is an infrastructure result, like a crash.
	 */
	private async checkInClone(
		clones: VerifierClones,
		rev: string,
		dod: VerificationPlan,
		baseSha: string,
		opts: VerifyOptions,
	): Promise<VerificationResult> {
		try {
			return await verifyInClone(clones, rev, "maintenance", dod, baseSha, {
				...opts,
				role: "merge-verify",
			});
		} catch (err) {
			if (opts.signal?.aborted) throw err;
			const detail = `the verification clone failed: ${err instanceof Error ? err.message : String(err)}`;
			return {
				passed: false,
				crashed: true,
				failureClass: "runtime",
				checks: dod.checks.map((check) => ({
					check: JSON.stringify(check),
					ok: false,
					classification: "crashed",
					failureClass: "runtime",
					detail,
				})),
			};
		}
	}

	/**
	 * Advisory brain second opinion for a failure `isInfrastructural` did not
	 * place: no green baseline, or the check passes at green. This is
	 * corroboration's blind spot (real regression vs flake).
	 *
	 * Disabled, absent or failed calls default to `"regression"`, so turning the
	 * brain off never misses a real regression.
	 */
	private async raiseMainRedSession(
		causeTaskId: string | undefined,
		tracked: TrackedRegression,
		lastResult: VerificationResult | undefined,
		green: string | undefined,
	): Promise<void> {
		if (!this.deps.sessions) return;
		const tail = lastResult
			? lastResult.checks
					.filter((c) => !c.ok)
					.map(
						(c) =>
							`- [${c.classification ?? "failed"}] ${c.check}\n${(c.detail ?? "").trim() || "(no output captured)"}`,
					)
					.join("\n\n")
			: `(no fresh output this pass; last seen: ${tracked.detail})`;
		await this.deps.sessions
			.raise({
				source: "main_red",
				sourceKey: causeTaskId ?? `regression-${tracked.since}`,
				...(causeTaskId ? { taskId: causeTaskId } : {}),
				title: causeTaskId
					? `${branchPhrase(this.deps.integrationBranch)} is red: ${causeTaskId} has not cleared after repeated attempts`
					: `${branchPhrase(this.deps.integrationBranch)} is red: the introducing merge is ambiguous`,
				summary:
					`The regression sweep has re-checked ${causeTaskId ?? "the failing check"} ${tracked.attempts} ` +
					`times since ${new Date(tracked.since).toISOString()} and its DoD still ` +
					`fails at the integration branch's tip. Merges have been paused this whole ` +
					`time (main_red), and self-repair (if it was ever admitted through the ` +
					`breaker for this cause) has not landed a fix.\n\n` +
					`Last observed output (tail, not head):\n${tail}`,
				whatWasTried: [
					`re-verified ${tracked.attempts} time(s) across separate sweeps, most recently ${new Date(tracked.lastCheckedAt).toISOString()}`,
					green
						? `corroborated against the commit where the check last passed (${green}); it passes there, so this is not an artifact of the sweep's own environment`
						: "no commit where the check passed is on record",
					this.deps.diagnose?.enabled
						? "the brain's second opinion (diagnose) was consulted on this failure and also read it as a real regression, not a flake or an environment problem"
						: "the brain was not consulted (disabled); no second opinion beyond the deterministic checks above",
				],
				environment:
					"The sweep runs each check in a disposable clone of the integration " +
					"tip, inside the no-network merge-verify sandbox, torn down after " +
					"every pass. The clone holds only tracked files: no installed " +
					"dependencies and no ambient environment, so a check that needs " +
					"either fails here in ways that do not reproduce in your own shell. " +
					"Reproduce in a fresh clone of the integration branch to rule that " +
					"out before trusting this as a genuine regression.",
				hypothesis:
					(causeTaskId
						? `The merge attributed to ${causeTaskId} is the only candidate since the check last passed. `
						: "More than one merge (or no recorded merge) separates the passing and failing commits, so mfw refused to guess which task caused it. ") +
					"The check is failing on the " +
					"integration branch; corroboration ruled out \"the sweep's own " +
					'environment" as the cause (or found nothing to corroborate ' +
					"against yet), but it cannot rule out a flake, nor point at the " +
					"specific commit responsible if other work has merged since.",
			} satisfies RaiseInput)
			.catch((e) => {
				this.deps.log.warn(
					{ err: e, taskId: causeTaskId },
					"could not raise a session for the escalated main_red",
				);
			});
	}

	private async unambiguousCauseTask(
		green: string,
		tipSha: string,
	): Promise<string | undefined> {
		if (!tipSha || green === tipSha) return undefined;
		const candidates = await this.deps.handle.db
			.select()
			.from(eventRows)
			.where(eq(eventRows.type, "merge.completed"));
		const taskIds = new Set<string>();
		for (const event of candidates) {
			const sha = (event.payload as { sha?: string }).sha;
			// The merge the check passed on did not break it.
			if (!sha || !event.taskId || sha === green) continue;
			const afterGreen = await git(
				["merge-base", "--is-ancestor", green, sha],
				this.deps.projectRoot,
			);
			const beforeTip = await git(
				["merge-base", "--is-ancestor", sha, tipSha],
				this.deps.projectRoot,
			);
			if (afterGreen.exitCode === 0 && beforeTip.exitCode === 0) {
				taskIds.add(event.taskId);
			}
		}
		return taskIds.size === 1 ? [...taskIds][0] : undefined;
	}

	private async diagnoseVerdict(
		taskId: string,
		result: VerificationResult,
		opts: VerifyOptions,
	): Promise<"regression" | "environment" | "flaky"> {
		if (!this.deps.diagnose?.enabled) return "regression";
		// Only the ambiguous residue goes to the model; facts already decided (e.g. a timeout beside an ambiguous failure) are not reinterpreted.
		const failing = result.checks.filter(
			(c) =>
				!c.ok &&
				c.classification !== "timeout" &&
				c.classification !== "crashed",
		);
		if (failing.length === 0) return "regression";
		const exitCodes = new Set(failing.map((c) => c.exitCode));
		const outcome = await this.deps.diagnose
			.diagnose({
				taskId,
				check: failing.map((c) => c.check).join(", ") || "(unknown check)",
				outputTail: failing
					.map(
						(c) =>
							`- [${c.classification ?? "other"}] ${c.check}: ${c.detail ?? ""}`,
					)
					.join("\n"),
				exitCode: exitCodes.size === 1 ? (failing[0]?.exitCode ?? null) : null,
				environment: [
					"regression sweep in a disposable clone of the integration tip",
					describeVerificationEnvironment(opts),
				].join("; "),
				// Only asked of a check that passes where it last passed.
				passesAtGreenSha: true,
			})
			.catch(
				(e: unknown): DiagnoseResult => ({
					status: "failed",
					reason: e instanceof Error ? e.message : String(e),
				}),
			);
		return outcome.status === "ok" && outcome.verdict
			? outcome.verdict
			: "regression";
	}

	async isMainRed(): Promise<boolean> {
		return (await this.mainRedState()).red;
	}

	private async mainRedState(): Promise<{
		red: boolean;
		since: number;
		causeTaskId?: string;
		escalated: boolean;
		repairRunId?: string;
		incidentId?: string;
	}> {
		const [row] = await this.deps.handle.db
			.select()
			.from(engineKv)
			.where(eq(engineKv.key, "main_red"));
		const v = row?.value as
			| {
					red?: boolean;
					since?: number;
					causeTaskId?: string;
					escalated?: boolean;
					repairRunId?: string;
					incidentId?: string;
			  }
			| undefined;
		return {
			red: v?.red === true,
			since: v?.since ?? this.now(),
			causeTaskId: v?.causeTaskId,
			escalated: v?.escalated === true,
			repairRunId: v?.repairRunId,
			incidentId: v?.incidentId,
		};
	}

	/**
	 * Flip the breaker. The kv row is upserted every call (`escalated` can change
	 * while `red` stays true), but `main.red` fires only on an actual transition.
	 * `main.red_escalated` fires once, when a pass first crosses
	 * `ESCALATE_AFTER_SWEEPS`.
	 */
	async setMainRed(
		red: boolean,
		causeTaskId?: string,
		escalated = false,
	): Promise<void> {
		const prev = await this.mainRedState();
		const changed = prev.red !== red;
		const sameIncident = prev.red && prev.causeTaskId === causeTaskId;
		const since = changed || !sameIncident ? this.now() : prev.since;
		const value = {
			red,
			since,
			causeTaskId,
			escalated,
			...(red && sameIncident && prev.repairRunId
				? { repairRunId: prev.repairRunId }
				: {}),
			...(red
				? {
						incidentId:
							sameIncident && prev.incidentId
								? prev.incidentId
								: `regression-${since}`,
					}
				: {}),
		};
		const stored = await this.deps.handle.withTx(async (tx) => {
			await tx
				.insert(engineKv)
				.values({ key: "main_red", value, updatedAt: new Date() })
				.onConflictDoUpdate({
					target: engineKv.key,
					set: { value, updatedAt: new Date() },
				});
			const events = [];
			if (changed) {
				events.push(
					red
						? await appendEvent(tx, {
								type: "main.red",
								payload: {
									...(value.incidentId ? { incidentId: value.incidentId } : {}),
									...(causeTaskId ? { causeTaskId } : {}),
									detail: "regression sweep failed",
								},
							})
						: await appendEvent(tx, { type: "main.green", payload: {} }),
				);
			}
			// `main.red` fires only when the breaker trips: a cause named later gets its own record.
			if (red && !changed && causeTaskId && causeTaskId !== prev.causeTaskId) {
				events.push(
					await appendEvent(tx, {
						type: "main.red_attributed",
						payload: { causeTaskId },
					}),
				);
			}
			if (escalated && !prev.escalated && causeTaskId) {
				events.push(
					await appendEvent(tx, {
						type: "main.red_escalated",
						payload: { causeTaskId },
					}),
				);
			}
			return events;
		});
		if (stored.length > 0) this.deps.bus.publish(stored);
		if (changed || escalated !== prev.escalated) {
			this.deps.log.warn(
				{ red, causeTaskId, escalated },
				"main health changed",
			);
		}
	}

	private async setRepairRun(runId: string, incidentId: string): Promise<void> {
		const current = await this.mainRedState();
		if (!current.red) return;
		const value = { ...current, repairRunId: runId, incidentId };
		const stored = await this.deps.handle.withTx(async (tx) => {
			await tx
				.insert(engineKv)
				.values({ key: "main_red", value, updatedAt: new Date() })
				.onConflictDoUpdate({
					target: engineKv.key,
					set: { value, updatedAt: new Date() },
				});
			return appendEvent(tx, {
				type: "recovery.started",
				...(current.causeTaskId ? { taskId: current.causeTaskId } : {}),
				runId,
				payload: { incidentId },
			});
		});
		this.deps.bus.publish([stored]);
	}

	/** Unresolved regressions by check; persists across sweeps. */
	private async getRegressions(): Promise<Regressions> {
		const [row] = await this.deps.handle.db
			.select()
			.from(engineKv)
			.where(eq(engineKv.key, REGRESSIONS_KEY));
		const stored = (row?.value ?? {}) as Partial<Regressions>;
		return Object.fromEntries(
			Object.entries(stored).filter(
				(e): e is [string, TrackedRegression] =>
					!!e[1]?.check && Array.isArray(e[1].holders),
			),
		);
	}

	private setRegressions(value: Regressions): Promise<void> {
		return this.putKv(REGRESSIONS_KEY, value);
	}

	private async putKv(
		key: string,
		value: Record<string, unknown>,
	): Promise<void> {
		await this.deps.handle.withTx((tx) =>
			tx
				.insert(engineKv)
				.values({ key, value, updatedAt: new Date() })
				.onConflictDoUpdate({
					target: engineKv.key,
					set: { value, updatedAt: new Date() },
				}),
		);
	}

	/** Persisted visibility for the infra case: as unmissable as a regression but gates nothing. Clears itself when a pass finds nothing infrastructural. */
	private async setInfraState(
		taskIds: string[],
		detail = "a check either crashed (killed by a signal) or also fails at the " +
			"commit where it last passed; this looks like a sweep, " +
			"toolchain, or infrastructure problem, not a code regression",
	): Promise<void> {
		await updateInfraState(
			{ handle: this.deps.handle, bus: this.deps.bus, now: this.now },
			"sweep_infra",
			taskIds,
			detail,
			(value) => ({
				type: "sweep.infra_failure",
				payload: { taskIds: value.taskIds, attempts: value.attempts },
			}),
		);
	}

	/**
	 * Audit the whole `in_progress` column, including tasks never claimed: a live
	 * run keeps its task, anything else is released. Also promotes newly eligible
	 * tasks. Safety net for crashes between claim and run start and for hand edits.
	 *
	 * A draft mid-expansion holds a claim (`claimedByRunId` + lease) but stays in
	 * `draft`, so the scan above never sees it, and `expireStaleLeases` is never
	 * called. A claim orphaned by a crash would leave the card "expanding" forever,
	 * so drafts are audited the same way: a live run keeps the claim (lease
	 * renewed), else it is released to unclaimed `draft`.
	 */
	async groom(): Promise<GroomResult> {
		const inProgress = await this.deps.tasks.list("in_progress");
		let released = 0;
		const audit = async (task: (typeof inProgress)[number]) => {
			if (task.claimedByRunId) {
				const run = await this.deps.registry.get(task.claimedByRunId);
				const live = run && CLAIM_HOLDING_RUN_STATES.includes(run.state);
				// A live run keeps its task. Releasing on lease age alone handed it to a second agent mid-run; the run row is authoritative and stale rows are fixed by the supervisor or boot reconciliation.
				if (
					live ||
					(await this.deps.registry.hasPendingCleanup(task.claimedByRunId))
				) {
					await this.deps.tasks.renewLease(task.claimedByRunId, this.leaseMs);
					return;
				}
			}
			// Keyed on the claim seen above: if it moved to a new run, `release` no-ops. A task with no claim matches `expectedRunId: null` and goes back to `ready` with a reason saying so.
			const rec = await this.deps.tasks.release(
				task.id,
				task.claimedByRunId,
				"ready",
				"boot",
				task.claimedByRunId
					? "claiming run is no longer active"
					: "in_progress task had no claim or live run",
			);
			if (rec) released++;
		};
		await eachIsolated(
			inProgress,
			audit,
			this.deps.log,
			"could not check a task's claim",
		);

		const drafts = await this.deps.tasks.list("draft");
		const auditDraft = async (task: (typeof drafts)[number]) => {
			if (!task.claimedByRunId) return;
			const run = await this.deps.registry.get(task.claimedByRunId);
			const live = run && CLAIM_HOLDING_RUN_STATES.includes(run.state);
			if (
				live ||
				(await this.deps.registry.hasPendingCleanup(task.claimedByRunId))
			) {
				await this.deps.tasks.renewLease(task.claimedByRunId, this.leaseMs);
				return;
			}
			const rec = await this.deps.tasks.release(
				task.id,
				task.claimedByRunId,
				"draft",
				"boot",
				"draft expansion run is no longer active",
			);
			if (rec) released++;
		};
		await eachIsolated(
			drafts,
			auditDraft,
			this.deps.log,
			"could not check a draft's claim",
		);

		const promoted = await this.deps.tasks.promoteReady();
		return { staleClaimsReleased: released, promoted };
	}

	/** Command predicates are inert until armed by an operator outside the
	 * repository. Every attempt is audited before executing and after finishing. */
	async reopenByCommand(signal?: AbortSignal): Promise<ReopenResult> {
		const result: ReopenResult = { checked: [], reopened: [] };
		if (
			this.reopening ||
			(this.deps.dispatching && !(await this.deps.dispatching()))
		)
			return result;
		this.reopening = true;
		try {
			for (const candidate of this.deps.tasks.reopenCommandCandidates()) {
				if (signal?.aborted) break;
				const prefix =
					(await this.deps.tasks.savedProjectChecks()).checkPrefix ?? undefined;
				const hash = reopenDefinitionHash(
					candidate.conditions,
					prefix,
					this.deps.integrationBranch,
				);
				const policy = (
					await loadReopenPolicies(this.deps.projectRoot, this.deps.mfwHome)
				)[candidate.id];
				if (!policy || policy.hash !== hash) continue;
				const key = `reopen_check:${candidate.id}`;
				const [previous] = await this.deps.handle.db
					.select()
					.from(engineKv)
					.where(eq(engineKv.key, key));
				const last = previous?.value as { at?: number } | undefined;
				if (
					last?.at !== undefined &&
					this.now() - last.at < REOPEN_CHECK_INTERVAL_MS
				)
					continue;
				const attemptId = randomUUID();
				const audit = {
					attemptId,
					definitionHash: hash,
					checkout: policy.checkout,
				};
				const started = await this.deps.handle.withTx(async (tx) => {
					await tx
						.insert(engineKv)
						.values({
							key,
							value: { at: this.now(), hash, attemptId },
							updatedAt: new Date(),
						})
						.onConflictDoUpdate({
							target: engineKv.key,
							set: {
								value: { at: this.now(), hash, attemptId },
								updatedAt: new Date(),
							},
						});
					return appendEvent(tx, {
						type: "task.reopen_check",
						taskId: candidate.id,
						payload: {
							...audit,
							phase: "started",
							detail: JSON.stringify(candidate.conditions),
						},
					});
				});
				this.deps.bus.publish([started]);
				result.checked.push(candidate.id);
				let outcome: "passed" | "failed" | "error" = "error";
				let detail = "";
				try {
					// Armed or not, the command runs on repository content, so it runs
					// in a clone of the integration tip and never on the host.
					const clones = createCheckClones(this.deps.projectRoot);
					if (!clones?.checkRunner) {
						throw new Error("this project has no verifier sandbox");
					}
					const verified = await verifyInClone(
						clones,
						this.deps.integrationBranch,
						"reopen",
						{ verifier: "deterministic", checks: candidate.commands },
						"",
						{
							checkPrefix: prefix,
							defaultTimeoutMs: 5 * 60_000,
							signal,
							role: "merge-verify",
						},
					);
					// A check that could not run proves nothing either way.
					outcome = verified.passed
						? "passed"
						: verified.crashed
							? "error"
							: "failed";
					detail = JSON.stringify({
						conditions: candidate.conditions,
						result: verified,
					});
				} catch (error) {
					detail = error instanceof Error ? error.message : String(error);
				} finally {
					const finished = await this.deps.handle.withTx((tx) =>
						appendEvent(tx, {
							type: "task.reopen_check",
							taskId: candidate.id,
							payload: { ...audit, phase: "finished", outcome, detail },
						}),
					);
					this.deps.bus.publish([finished]);
				}
				const stillArmed = (
					await loadReopenPolicies(this.deps.projectRoot, this.deps.mfwHome)
				)[candidate.id];
				if (
					outcome === "passed" &&
					stillArmed?.hash === hash &&
					(!this.deps.dispatching || (await this.deps.dispatching())) &&
					(await this.deps.tasks.reopen(candidate.id, candidate.conditions))
				)
					result.reopened.push(candidate.id);
			}
		} finally {
			this.reopening = false;
		}
		return result;
	}

	/**
	 * Bounded history: prune old terminal run directories, and remove only
	 * positively owned, clean, integrated workspaces no live run or preserved-work
	 * pointer still references. A historical row never authorizes deleting an
	 * unmerged branch; a finished run's `mfw/` branch whose tip the integration
	 * branch already contains is deleted, since that loses nothing.
	 */
	async gc(
		opts: { keepRuns?: number; retentionDays?: number } = {},
	): Promise<GcResult> {
		const keepRuns =
			opts.keepRuns ?? this.deps.runRetention?.keep ?? DEFAULT_RUN_KEEP;
		const retentionDays =
			opts.retentionDays ??
			this.deps.runRetention?.days ??
			DEFAULT_RUN_RETENTION_DAYS;
		const cutoff =
			(this.deps.now?.() ?? Date.now()) - retentionDays * 86_400_000;
		const allRuns = await this.deps.registry.list({});
		const pendingCleanup = new Set<string>();
		for (const run of allRuns) {
			if (await this.deps.registry.hasPendingCleanup(run.id))
				pendingCleanup.add(run.id);
		}

		// --- run dirs ---
		const terminal = await this.deps.registry.list({
			states: [
				"completed",
				"failed",
				"killed",
				"interrupted",
				"rate_limited",
				"finalize_error",
			],
		});
		terminal.sort(
			(a, b) =>
				(b.finishedAt ?? b.startedAt).getTime() -
				(a.finishedAt ?? a.startedAt).getTime(),
		);
		let runDirsPruned = 0;
		for (const run of terminal.slice(keepRuns)) {
			if (pendingCleanup.has(run.id)) continue;
			// Younger than the retention window: kept regardless of count.
			if ((run.finishedAt ?? run.startedAt).getTime() > cutoff) continue;
			const dir = this.deps.registry.runDir(run.id);
			// The summary is written first; a run whose summary cannot be
			// recorded keeps its transcript for the next pass.
			if (run.transcriptSummary === null) {
				try {
					const summary = await summarizeTranscript(
						runEventsPath(dir),
						this.deps.now?.() ?? Date.now(),
					);
					await this.deps.registry.recordTranscriptSummary(
						run.id,
						summary as unknown as Record<string, unknown>,
					);
				} catch (e) {
					this.deps.log.warn(
						{ err: e, runId: run.id },
						"transcript summary failed; keeping the run directory",
					);
					continue;
				}
			}
			await rm(dir, { recursive: true, force: true });
			runDirsPruned++;
		}

		// --- run workspaces ---
		const wm = createRunWorkspace(this.deps.projectRoot);
		const liveStates = new Set<string>([
			"starting",
			"running",
			"ended",
			"finalizing",
			"merging",
			// An import parked for human approval keeps its workspace: it is the work being judged.
			"needs_review",
		]);
		const liveRuns = allRuns.filter(
			(run) => liveStates.has(run.state) || pendingCleanup.has(run.id),
		);
		const allTasks = await this.deps.tasks.list();
		const preserved = new Set(
			allTasks.map((t) => t.preservedWorkspace).filter((p): p is string => !!p),
		);
		// Tasks in review or blocked keep their workspace even without a preserved pointer (T14/T15 release without a gc step).
		const awaitingHuman = new Set(
			allTasks
				.filter((t) => t.status === "review" || t.status === "blocked")
				.map((t) => t.id),
		);
		for (const run of allRuns) {
			if (run.taskId && awaitingHuman.has(run.taskId) && run.workspacePath) {
				preserved.add(run.workspacePath);
			}
		}
		const keepPaths = new Set([
			...liveRuns
				.map((run) => run.workspacePath)
				.filter((path): path is string => !!path)
				.map((path) => resolve(path)),
			...[...preserved].map((path) => resolve(path)),
		]);

		// Only a workspace with the durable identity from RunWorkspace.seed()
		// (`$MFW_HOME/workspaces/<runId>`, branch `mfw/<runId>`) whose creator row
		// matches is removable.
		const registered = new Set((await wm.list()).map((path) => resolve(path)));
		const ownedCandidates = new Map<
			string,
			{ branch: string; baseSha: string }
		>();
		for (const run of allRuns) {
			if (!run.workspacePath || !run.branch || !run.baseSha) continue;
			const path = resolve(run.workspacePath);
			if (path !== resolve(wm.paths(run.id).workPath)) continue;
			if (run.branch !== `mfw/${run.id}`) continue;
			if (!registered.has(path)) continue;
			const durableOwner = await wm.ownership(path);
			if (
				!durableOwner ||
				durableOwner.runId !== run.id ||
				durableOwner.branch !== run.branch ||
				durableOwner.baseSha !== run.baseSha
			) {
				continue;
			}
			ownedCandidates.set(path, {
				branch: run.branch,
				baseSha: run.baseSha,
			});
		}

		let workspacesRemoved = 0;
		for (const [path, owned] of ownedCandidates) {
			if (keepPaths.has(path)) continue;

			// Never erase work: preserve a clone whose result was never imported,
			// or whose imported tip has not landed. GC is not a finalizer.
			// The first read performs the end-of-run import. The newest work
			// includes the WIP snapshot of anything left uncommitted.
			const imported = await wm
				.fetchResult({ path, ...owned })
				.then(() => wm.newestWorkOf({ path }))
				.catch(() => null);
			const localChanges = await wm.hasLocalChanges({ path }).catch(() => true);
			const integrated = imported
				? await git(
						[
							"merge-base",
							"--is-ancestor",
							imported,
							this.deps.integrationBranch,
						],
						this.deps.projectRoot,
					)
				: null;
			if (localChanges || integrated?.exitCode !== 0) {
				this.deps.log.warn(
					{ path, branch: owned.branch },
					"preserving a run workspace: its result is not proven landed",
				);
				continue;
			}

			try {
				await wm.remove(
					{ path, branch: owned.branch, baseSha: owned.baseSha },
					{ force: false, deleteBranch: false },
				);
			} catch (error) {
				this.deps.log.warn(
					{ path, error },
					"preserving a run workspace: its removal was refused",
				);
				continue;
			}
			workspacesRemoved++;
		}
		return { runDirsPruned, workspacesRemoved };
	}

	/**
	 * The supervisor's maintenance hook, failures logged not hidden. Exclusive
	 * (the default, no provider run live) runs everything. Non-exclusive runs
	 * only the cheap steps, groom and gc; operator commands and the regression
	 * sweep wait for an idle pass. Draft expansion is not a maintenance step:
	 * the brain spawns a `plan`-role run for each draft.
	 */
	async tick(
		signal?: AbortSignal,
		opts: { exclusive?: boolean } = {},
	): Promise<void> {
		const exclusive = opts.exclusive ?? true;
		const steps = [
			["groom", () => this.groom()],
			["reopenByCommand", () => this.reopenByCommand(signal)],
			["gc", () => this.gc()],
			["regressionSweep", () => this.regressionSweep(25, signal)],
		] as const;
		for (const [name, fn] of steps) {
			if (!exclusive && name !== "groom" && name !== "gc") continue;
			try {
				const result = await fn();
				this.deps.log.debug({ maintenance: name, result }, "maintenance step");
			} catch (e) {
				if (signal?.aborted) throw e;
				// Never silent: a swallowed failure made a stopped sweep look like a passing one.
				this.deps.log.error({ err: e, step: name }, "maintenance step failed");
			}
		}
	}
}
