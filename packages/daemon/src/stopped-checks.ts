import { createHash } from "node:crypto";
import type { ProjectDbHandle } from "@mfw/db/client";
import { engineKv } from "@mfw/db/schema";
import { inArray } from "drizzle-orm";
import { type Check, checkKey } from "./checks-baseline.ts";
import { runKey } from "./landing-checks.ts";
import type { VerificationPlan } from "./tasks/types.ts";

/**
 * The owner's decisions to stop requiring a check, in host storage.
 *
 * "Stop requiring this check" ends the requirement in every place that has it
 * then (`TaskService.stopPlaces`). What the host can rewrite is rewritten: the
 * project's checks, saved and accepted, every card and floor, every waiting
 * approval. Two kinds of place are not rewritten, and go without the check by
 * the record here, applied where checks are read off them (`planWithout`): a
 * card that cannot be read, until a write of its checks through mfw; and a
 * recurring definition, whose file mfw does not edit, while its file lists the
 * check as it did then. Reading never changes a record: only a write of the
 * card, or a task made from the definition once its listing differs.
 *
 * After the decision the check is new wherever it is written again, and is
 * required there. The owner writes it like any other. Nobody else may add it
 * back through mfw (`CheckStoppedError`).
 */

/** What stopping matches: the exact command and the exit code it is expected
 *  to end with. A check of files is matched whole. */
export const stopKey = (check: Check): string =>
	"run" in check
		? runKey({ run: check.run, exit: check.expect_exit ?? 0 })
		: checkKey(check);

/** Names a stopped command to the owner's action without being it. */
export const stopId = (key: string): string =>
	createHash("sha256").update(key).digest("hex").slice(0, 32);

export const without = (
	checks: readonly Check[],
	keys: ReadonlySet<string>,
): Check[] => checks.filter((c) => !keys.has(stopKey(c)));

/** A plan without those checks: the same plan when it has none of them. */
export function planWithout(
	plan: VerificationPlan | null,
	keys: ReadonlySet<string>,
): VerificationPlan | null {
	if (!plan || keys.size === 0) return plan;
	const checks = without(plan.checks, keys);
	if (checks.length === plan.checks.length) return plan;
	return checks.length > 0 ? { ...plan, checks } : null;
}

export class CheckStoppedError extends Error {
	readonly code = "check_stopped";
	constructor(readonly checks: readonly Check[]) {
		super(
			"the owner stopped requiring this check; only the owner can require it again, on the task or in the project's settings. Leave it out.",
		);
		this.name = "CheckStoppedError";
	}
}

/** The commands the owner stopped requiring and has not written since. */
type Stopped = Record<string, { at: number }>;
/** The places that go without a stopped check: by place, by key, whether a
 *  definition's file listed it then. */
type LeftOut = Record<string, Record<string, boolean>>;

const STOPPED_KEY = "checks_stopped";
const LEFT_OUT_KEY = "checks_left_out";

const NONE: ReadonlySet<string> = new Set();

export class StoppedChecks {
	private stoppedNow: Stopped = {};
	private leftOutNow: LeftOut = {};
	/** The keys stopped since this daemon started, in order. */
	private readonly decided: string[] = [];

	constructor(private readonly handle: ProjectDbHandle) {}

	/** Once at attach: this service is the only writer of these rows. */
	async load(): Promise<void> {
		const rows = await this.handle.db
			.select()
			.from(engineKv)
			.where(inArray(engineKv.key, [STOPPED_KEY, LEFT_OUT_KEY]));
		const at = (key: string) => rows.find((r) => r.key === key)?.value;
		this.stoppedNow = (at(STOPPED_KEY) as Stopped | undefined) ?? {};
		this.leftOutNow = (at(LEFT_OUT_KEY) as LeftOut | undefined) ?? {};
	}

	isStopped(check: Check): boolean {
		return Object.hasOwn(this.stoppedNow, stopKey(check));
	}

	/** The checks among these that only the owner may write again. */
	stoppedAmong(checks: readonly Check[]): Check[] {
		return checks.filter((c) => this.isStopped(c));
	}

	/** The keys of every command the owner stopped and has not written since. */
	stoppedKeys(): ReadonlySet<string> {
		return new Set(Object.keys(this.stoppedNow));
	}

	/** A point to ask `stoppedSince` from. */
	mark(): number {
		return this.decided.length;
	}

	/** The keys stopped after `mark`: what a sweep that began there makes
	 *  nothing of. */
	stoppedSince(mark: number): ReadonlySet<string> {
		return new Set(this.decided.slice(mark));
	}

	/**
	 * What this place goes without. `listed`: the keys a definition's file lists
	 * now; what it lists otherwise than it did then counts again.
	 */
	leftOut(place: string, listed?: ReadonlySet<string>): ReadonlySet<string> {
		const entry = this.leftOutNow[place];
		if (!entry) return NONE;
		return new Set(
			Object.entries(entry)
				.filter(([key, then]) => !listed || listed.has(key) === then)
				.map(([key]) => key),
		);
	}

	/** The owner stopped requiring `key`. */
	async stop(
		key: string,
		places: readonly { place: string; listed: boolean }[],
	): Promise<void> {
		this.stoppedNow = { ...this.stoppedNow, [key]: { at: Date.now() } };
		this.decided.push(key);
		await this.save(STOPPED_KEY, this.stoppedNow);
		await this.leaveOut(key, places);
	}

	/** These places go without `key` from now. */
	async leaveOut(
		key: string,
		places: readonly { place: string; listed: boolean }[],
	): Promise<void> {
		if (places.length === 0) return;
		const next = { ...this.leftOutNow };
		for (const { place, listed } of places)
			next[place] = { ...next[place], [key]: listed };
		this.leftOutNow = next;
		await this.save(LEFT_OUT_KEY, next);
	}

	/** The owner wrote or accepted these: ordinary checks again. */
	async ownerRequires(checks: readonly Check[]): Promise<void> {
		const written = new Set(checks.map(stopKey));
		const kept = Object.entries(this.stoppedNow).filter(
			([key]) => !written.has(key),
		);
		if (kept.length === Object.keys(this.stoppedNow).length) return;
		this.stoppedNow = Object.fromEntries(kept);
		await this.save(STOPPED_KEY, this.stoppedNow);
	}

	/**
	 * A write settles what `place` goes without: with `listed`, a task made from
	 * a definition forgets what its file now lists otherwise than it did then;
	 * without, a write of a card's checks forgets all of it.
	 */
	async settle(place: string, listed?: ReadonlySet<string>): Promise<void> {
		const entry = this.leftOutNow[place];
		if (!entry) return;
		const kept = listed
			? Object.entries(entry).filter(([key, then]) => listed.has(key) === then)
			: [];
		if (kept.length === Object.keys(entry).length) return;
		const next = { ...this.leftOutNow };
		if (kept.length > 0) next[place] = Object.fromEntries(kept);
		else delete next[place];
		this.leftOutNow = next;
		await this.save(LEFT_OUT_KEY, next);
	}

	private async save(key: string, value: Record<string, unknown>) {
		await this.handle.withTx((tx) =>
			tx
				.insert(engineKv)
				.values({ key, value, updatedAt: new Date() })
				.onConflictDoUpdate({
					target: engineKv.key,
					set: { value, updatedAt: new Date() },
				}),
		);
	}
}
