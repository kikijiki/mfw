import { AsyncLocalStorage } from "node:async_hooks";
import { PLAIN } from "./lead/plain-errors.ts";

/**
 * Mutual exclusion, per task, between the two things that must never overlap:
 * landing a task's work, and withdrawing it.
 *
 * Without it a re-check inside the merge is not enough: a rejection could pass
 * "nothing is landing", then write the board after the branch had already moved.
 *
 * - `change` (reject, move, discard, delete, approve): refused with
 *   `LandingNowError` while the task is landing; otherwise changes to one task
 *   run one at a time.
 * - `land`: waits for the change in progress, then holds the task until the
 *   branch has moved and the task is closed. Later changes are refused.
 * - `serial`: waits like `land` and refuses nothing (cancellation, a scan).
 *
 * Reentrant along one async chain. Lock order: this gate, then the board's
 * claim lock, never the reverse. In process only: one daemon owns a project.
 */

export class LandingNowError extends Error {
	constructor(readonly taskId: string) {
		super(PLAIN.landingNow);
		this.name = "LandingNowError";
	}
}

interface Hold {
	taskId: string;
	/** False once released: work the section left running holds nothing. */
	live: boolean;
}

export class LandingGate {
	private readonly landing = new Set<string>();
	/** The tail of each task's queue; a section awaits it before it runs. */
	private readonly tails = new Map<string, Promise<void>>();
	private readonly held = new AsyncLocalStorage<readonly Hold[]>();

	isLanding(taskId: string): boolean {
		return this.landing.has(taskId);
	}

	/** The tasks landing now. */
	landingIds(): Iterable<string> {
		return this.landing;
	}

	private holds(taskId: string): boolean {
		return (this.held.getStore() ?? []).some(
			(h) => h.live && h.taskId === taskId,
		);
	}

	/** Throws while `taskId` is landing, unless this chain is the landing. */
	assertNotLanding(taskId: string): void {
		if (this.landing.has(taskId) && !this.holds(taskId))
			throw new LandingNowError(taskId);
	}

	async change<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
		if (this.holds(taskId)) return fn();
		this.assertNotLanding(taskId);
		return this.exclusive(taskId, () => {
			// A landing may have started while this change waited its turn.
			if (this.landing.has(taskId)) throw new LandingNowError(taskId);
			return fn();
		});
	}

	async land<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
		return this.serial(taskId, async () => {
			const outer = this.landing.has(taskId);
			this.landing.add(taskId);
			try {
				return await fn();
			} finally {
				if (!outer) this.landing.delete(taskId);
			}
		});
	}

	/** Run `fn` once nothing else holds the task, waiting rather than refusing:
	 *  for work that must see how a landing in progress ends. */
	serial<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
		return this.holds(taskId) ? fn() : this.exclusive(taskId, fn);
	}

	private async exclusive<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
		const before = this.tails.get(taskId) ?? Promise.resolve();
		let release!: () => void;
		const mine = new Promise<void>((resolve) => {
			release = resolve;
		});
		const tail = before.then(() => mine);
		this.tails.set(taskId, tail);
		await before;
		const hold: Hold = { taskId, live: true };
		try {
			return await this.held.run([...(this.held.getStore() ?? []), hold], fn);
		} finally {
			hold.live = false;
			release();
			if (this.tails.get(taskId) === tail) this.tails.delete(taskId);
		}
	}
}
