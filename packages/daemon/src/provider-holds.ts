import { createHash } from "node:crypto";
import { z } from "zod";
import { AUTH_HOLD_REASON } from "./auth-failure.ts";
import type { ResourceStore } from "./resources/store.ts";
import { ResourceError } from "./resources/types.ts";
import type { ProviderHold } from "./routing.ts";

/**
 * Machine-wide holds on provider accounts, as pool holds in the resource core.
 * A quota belongs to an account and one account serves every project here, so
 * a Claude limit hit in project A holds Claude in project B and never Codex.
 *
 * Keys are `routing.holdKeyOf(harness, endpoint)`, so a hold parks exactly the
 * work that needs that account. An unreadable hold throws: it never reads as
 * "no hold". The project-level `dispatch_hold` (manual quiet periods, trigger
 * `hold_dispatch`) still holds every provider of that one project.
 *
 * An account's holds are a SET. Each source (a rate limit, a failed login, the
 * usage monitor, each project's spending limit) places its own and clears its
 * own: none replaces, shortens or hides another, and the account is held while
 * any is left. A spending limit is never read from here to refuse a start: the
 * budget service is asked itself (`spend-gate.ts`). Its hold only makes
 * routing prefer a free account.
 *
 * A rate-limit or login message from a run is sandbox-reported: an agent can
 * forge it. {@link ProviderHoldStore.report} therefore holds only the reporting
 * project, for a short time, and becomes machine-wide only when a second
 * project reports the same account within a few minutes.
 */

/** The longest a hold taken from an agent's own report can last unconfirmed. */
export const MAX_REPORTED_HOLD_MS = 60 * 60_000;
/** Used when a report names no usable reset time. */
const REPORTED_HOLD_FALLBACK_MS = 15 * 60_000;
/** How close together two projects' reports must be to confirm each other. */
export const REPORT_CONFIRM_WINDOW_MS = 15 * 60_000;
const MAX_REPORTS_PER_KEY = 32;

/** The hold of one account in one project (`projectRef`). Never read as a machine-wide key. */
export function projectHoldKey(key: string, ref: string): string {
	return `${key}#ref:${ref}`;
}

/** How an earlier version keyed such a hold, by the project's name. */
const NAME_KEYED = "#project:";

/**
 * Whether a stored hold applies to the project `ref`: a machine-wide one, its
 * own, or one an earlier version keyed by name. Whose that last one was cannot
 * be known (the name may since have been rewritten or taken by another), and a
 * hold only restricts, so it holds every project until it expires.
 */
export function holdAppliesTo(key: string, ref: string): boolean {
	if (key.includes(NAME_KEYED)) return true;
	const at = key.indexOf("#ref:");
	return at < 0 || key === projectHoldKey(key.slice(0, at), ref);
}

/** The account and the one project a stored key names, if it names one. */
export function splitHoldKey(key: string): {
	account: string;
	ref: string | null;
	nameKeyed: boolean;
} {
	const named = key.indexOf(NAME_KEYED);
	if (named >= 0)
		return { account: key.slice(0, named), ref: null, nameKeyed: true };
	const at = key.indexOf("#ref:");
	return at < 0
		? { account: key, ref: null, nameKeyed: false }
		: {
				account: key.slice(0, at),
				ref: key.slice(at + "#ref:".length),
				nameKeyed: false,
			};
}

const HoldDetailSchema = z.object({
	key: z.string(),
	reason: z.string(),
	runId: z.string().optional(),
	project: z.string().optional(),
	since: z.number().optional(),
});

export interface StoredProviderHold {
	until: number;
	reason: string;
	runId?: string;
	project?: string;
	since?: number;
}

const POOL_PREFIX = "provider.";

/** The reason of the usage monitor's own holds starts with this (`usage-monitor.ts`). */
export const USAGE_HOLD_PREFIX = "subscription usage";

type ProviderHoldSource = "rate_limit" | "auth" | "usage" | "budget";

function holdSourceOf(reason: string): ProviderHoldSource {
	if (reason === "budget") return "budget";
	if (reason === AUTH_HOLD_REASON) return "auth";
	return reason.startsWith(USAGE_HOLD_PREFIX) ? "usage" : "rate_limit";
}

type HoldKind = "budget" | "auth" | "rate_limit";

const kindOf = (source: ProviderHoldSource): HoldKind =>
	source === "usage" ? "rate_limit" : source;

/** What keeps one source's hold apart from the account's others. */
function poolOf(
	key: string,
	source: ProviderHoldSource,
	project: string | undefined,
): string {
	// Two projects' limits on one account are two holds: neither lifts the other.
	if (source === "budget")
		return providerPoolId(`${key}\0budget\0${project ?? ""}`);
	if (source === "usage") return providerPoolId(`${key}\0usage`);
	return providerPoolId(key);
}

interface HeldEntry extends StoredProviderHold {
	pool: string;
	kind: HoldKind;
	source: ProviderHoldSource;
}

/** One pool per key; a hash keeps two keys that slug alike apart. */
export function providerPoolId(key: string): string {
	const slug = key
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^[^a-z0-9]+/, "")
		.slice(0, 48);
	const hash = createHash("sha256").update(key).digest("hex").slice(0, 8);
	return `${POOL_PREFIX}${slug || "x"}-${hash}`;
}

export class ProviderHoldStore {
	private chain: Promise<unknown> = Promise.resolve();

	constructor(
		private readonly store: ResourceStore,
		private readonly now: () => number = () => Date.now(),
	) {}

	private serialized<T>(fn: () => Promise<T>): Promise<T> {
		const run = this.chain.then(fn, fn);
		this.chain = run.catch(() => {});
		return run;
	}

	/** Every hold in force, by account key. */
	private async read(): Promise<Map<string, HeldEntry[]>> {
		const out = new Map<string, HeldEntry[]>();
		for (const hold of await this.store.holds()) {
			if (!hold.poolId.startsWith(POOL_PREFIX)) continue;
			if (
				hold.reason !== "budget" &&
				hold.reason !== "rate_limit" &&
				hold.reason !== "auth"
			)
				continue;
			let detail: z.infer<typeof HoldDetailSchema>;
			try {
				detail = HoldDetailSchema.parse(JSON.parse(hold.detail));
			} catch {
				throw new ResourceError(
					`unreadable provider hold on ${hold.poolId}`,
					"CORRUPT",
				);
			}
			if (hold.until === null) {
				throw new ResourceError(
					`provider hold on ${hold.poolId} has no expiry`,
					"CORRUPT",
				);
			}
			const of = out.get(detail.key) ?? [];
			out.set(detail.key, of);
			of.push({
				until: hold.until,
				reason: detail.reason,
				pool: hold.poolId,
				kind: hold.reason,
				source:
					hold.reason === "budget" ? "budget" : holdSourceOf(detail.reason),
				...(detail.runId ? { runId: detail.runId } : {}),
				...(detail.project ? { project: detail.project } : {}),
				...(detail.since === undefined ? {} : { since: detail.since }),
			});
		}
		// The one that lasts longest first: it says when the account is free.
		for (const of of out.values()) of.sort((a, b) => b.until - a.until);
		return out;
	}

	private public(hold: StoredProviderHold): StoredProviderHold {
		return {
			until: hold.until,
			reason: hold.reason,
			...(hold.runId ? { runId: hold.runId } : {}),
			...(hold.project ? { project: hold.project } : {}),
			...(hold.since === undefined ? {} : { since: hold.since }),
		};
	}

	private async place(
		key: string,
		hold: { until: number; reason: string; runId?: string; project?: string },
	): Promise<StoredProviderHold> {
		const source = holdSourceOf(hold.reason);
		const poolId = poolOf(key, source, hold.project);
		const kind = kindOf(source);
		// Only this source's own earlier hold: the others are not looked at.
		const current = (await this.read())
			.get(key)
			?.find((h) => h.pool === poolId && h.kind === kind);
		if (current && current.until >= hold.until) return this.public(current);
		await this.store.definePool({
			id: poolId,
			title: key,
			dimensions: [{ kind: "meter", name: "usage" }],
		});
		const since = current?.since ?? this.now();
		await this.store.placeHold({
			poolId,
			reason: kind,
			actor: "core",
			until: hold.until,
			detail: JSON.stringify({
				key,
				reason: hold.reason,
				since,
				...(hold.runId ? { runId: hold.runId } : {}),
				...(hold.project ? { project: hold.project } : {}),
			}),
		});
		return this.public({ ...hold, since });
	}

	/**
	 * Hold `key` machine-wide until `until`, keeping the furthest existing
	 * `until`. For host-observed facts only; an agent's claim goes to `report`.
	 */
	hold(
		key: string,
		hold: { until: number; reason: string; runId?: string; project?: string },
	): Promise<StoredProviderHold> {
		return this.serialized(() => this.place(key, hold));
	}

	/**
	 * Record an agent's rate-limit or login report. The hold is clamped and
	 * covers the reporting project, unless another project reported the same
	 * account recently. `confirmedUntil` applies only to that confirmed case.
	 */
	report(
		key: string,
		report: {
			project: string;
			until: number;
			reason: string;
			runId?: string;
			confirmedUntil?: number;
		},
	): Promise<{ scope: "project" | "machine"; key: string; until: number }> {
		return this.serialized(async () => {
			const now = this.now();
			// Counted apart from the reports earlier versions stored by name: a
			// renamed project must not confirm its own report.
			const projects = await this.store.recordProviderReport({
				key: `ref ${key}`,
				project: report.project,
				windowMs: REPORT_CONFIRM_WINDOW_MS,
				maxPerKey: MAX_REPORTS_PER_KEY,
			});
			const confirmed = projects.length >= 2;
			const usable = Number.isFinite(report.until) && report.until > now;
			const clamped = usable
				? Math.min(report.until, now + MAX_REPORTED_HOLD_MS)
				: now + REPORTED_HOLD_FALLBACK_MS;
			const until = confirmed ? (report.confirmedUntil ?? clamped) : clamped;
			const holdKey = confirmed ? key : projectHoldKey(key, report.project);
			const next = await this.place(holdKey, {
				until,
				reason: report.reason,
				project: report.project,
				...(report.runId ? { runId: report.runId } : {}),
			});
			return {
				scope: confirmed ? "machine" : "project",
				key: holdKey,
				until: next.until,
			};
		});
	}

	/** The routing view of one project (`projectRef`): machine holds plus its own. */
	forProject(ref: string): {
		snapshot(): Promise<(key: string) => ProviderHold | null>;
	} {
		return {
			snapshot: async () => {
				const holds = Object.entries(await this.active()).filter(([stored]) =>
					holdAppliesTo(stored, ref),
				);
				return (key) => {
					const candidates = holds
						.filter(([stored]) => splitHoldKey(stored).account === key)
						.map(([, hold]) => hold);
					if (candidates.length === 0) return null;
					const h = candidates.reduce((a, b) => (b.until > a.until ? b : a));
					return { until: h.until, reason: h.reason };
				};
			},
		};
	}

	/**
	 * Lift one source's hold (for `budget`, one project's) and no other. With no
	 * source, all of them: only for the owner's "clear" (Settings).
	 */
	clear(
		key: string,
		only?: { source: ProviderHoldSource; project?: string },
	): Promise<void> {
		return this.serialized(async () => {
			for (const h of (await this.read()).get(key) ?? []) {
				if (only && h.source !== only.source) continue;
				if (only?.project !== undefined && h.project !== only.project) continue;
				await this.store.clearHold(h.pool, h.kind, "core");
			}
		});
	}

	/** Per held account, the hold that lasts longest: until when it is held. */
	async active(): Promise<Record<string, StoredProviderHold>> {
		const held = await this.read();
		return Object.fromEntries(
			[...held].map(([key, of]) => [
				key,
				this.public(of[0] as StoredProviderHold),
			]),
		);
	}

	/**
	 * Every hold in force on every account. Ask this whether an account is held
	 * for a given reason: the longest one says nothing about the others.
	 */
	async activeAll(): Promise<Record<string, StoredProviderHold[]>> {
		const held = await this.read();
		return Object.fromEntries(
			[...held].map(([key, of]) => [key, of.map((h) => this.public(h))]),
		);
	}

	/** A synchronous lookup over one snapshot, the shape `routeRun` takes. */
	async snapshot(): Promise<(key: string) => ProviderHold | null> {
		const holds = await this.active();
		return (key) => {
			const h = holds[key];
			return h ? { until: h.until, reason: h.reason } : null;
		};
	}
}
