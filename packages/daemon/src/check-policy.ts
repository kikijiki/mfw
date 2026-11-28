import { createHash } from "node:crypto";
import { FALLBACK_MERGE_CHECKS, loadConfig } from "./config.ts";
import {
	combinedPlan,
	type LandingChecks,
	type ProjectChecks,
} from "./landing-checks.ts";
import type { VerificationPlan } from "./tasks/types.ts";

export interface Standing {
	file: string;
	fileChecks: ProjectChecks;
}

/**
 * THE source of a project's saved checks, for everything that runs, shows or
 * judges them: landing, the regression sweep, a run's own verification, the
 * agent's prompt and the review screen. Each call reads the config file, so a
 * change takes effect everywhere at once. Nothing holds on to what it
 * returned, and the daemon is not handed the checks when a project attaches.
 */
export interface SavedChecks {
	/** The project's checks as saved now. */
	project(): Promise<ProjectChecks>;
	/** What is saved now for a task: the project's, then its own. */
	of(taskPlan: VerificationPlan | null): Promise<LandingChecks>;
}

export function savedChecksFrom(
	read: () => Promise<ProjectChecks>,
): SavedChecks {
	return {
		project: read,
		of: async (taskPlan) => combinedWith(await read(), taskPlan),
	};
}

export const combinedWith = (
	saved: ProjectChecks,
	taskPlan: VerificationPlan | null,
): LandingChecks => ({
	plan: combinedPlan(saved.mergeChecks, taskPlan),
	prefix: saved.checkPrefix,
});

/**
 * The project's part of what a landing checks: its merge checks and its check
 * prefix. They live in the daemon's config file, so they can change under a
 * waiting approval through the settings, by hand, or while the daemon is down.
 * What is in force is what that file holds; an approval a person gave records
 * it.
 */
export class CheckPolicy {
	private tail: Promise<unknown> = Promise.resolve();

	private constructor(private readonly saved: SavedChecks) {}

	static async open(saved: SavedChecks): Promise<CheckPolicy> {
		// An unreadable config file stops the boot: nothing could be judged.
		await saved.project();
		return new CheckPolicy(saved);
	}

	/** The digests in force now. Throws when the config file cannot be read: an
	 *  unknown policy must never read as an accepted one. */
	inForce(): Promise<string[]> {
		return this.exclusive(() => this.read());
	}

	/**
	 * A change of the settings made through the daemon: nothing reads the policy
	 * between the write and `after`, which is told what was in force before it
	 * and after it.
	 */
	change<T>(
		write: () => Promise<T>,
		after: (
			before: string[],
			now: string[],
			standing: { before: Standing; now: Standing },
		) => Promise<void>,
	): Promise<T> {
		return this.exclusive(async () => {
			const before = await this.read();
			const was = await this.standingNow();
			const out = await write();
			await after(before, await this.read(), {
				before: was,
				now: await this.standingNow(),
			});
			return out;
		});
	}

	/** What the config file holds, and its digest. */
	standing(): Promise<Standing> {
		return this.exclusive(() => this.standingNow());
	}

	private async standingNow(): Promise<Standing> {
		const fileChecks = await this.saved.project();
		return { file: policyDigest(fileChecks), fileChecks };
	}

	private async read(): Promise<string[]> {
		return [policyDigest(await this.saved.project())];
	}

	private exclusive<T>(fn: () => Promise<T>): Promise<T> {
		const next = this.tail.then(fn);
		this.tail = next.catch(() => {});
		return next;
	}
}

/** The project checks the config file holds for `project`, defaults applied:
 *  the same reading the next boot would make. */
export function storedProjectChecks(
	mfwHome: string,
	project: string,
): () => Promise<ProjectChecks> {
	return async () => {
		const entry = (await loadConfig(mfwHome)).projects.find(
			(p) => p.name === project,
		);
		return projectChecksOf(entry ?? {});
	};
}

export function projectChecksOf(entry: {
	mergeChecks?: ProjectChecks["mergeChecks"];
	checkPrefix?: string | null;
}): ProjectChecks {
	return {
		mergeChecks:
			entry.mergeChecks !== undefined
				? entry.mergeChecks
				: FALLBACK_MERGE_CHECKS,
		checkPrefix: entry.checkPrefix?.trim() || null,
	};
}

export function policyDigest(checks: ProjectChecks): string {
	return createHash("sha256").update(stableJson(checks)).digest("hex");
}

/** JSON with object keys in order, so two readings of one value agree. */
export function stableJson(value: unknown): string {
	return JSON.stringify(value, (_key, v) =>
		v && typeof v === "object" && !Array.isArray(v)
			? Object.fromEntries(
					Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
				)
			: v,
	);
}
