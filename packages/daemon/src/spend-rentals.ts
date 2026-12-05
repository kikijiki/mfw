/**
 * What a rental's estimate was charged for: the stretch of the rental, and how
 * many of the ledger's estimate dollars that accounts for. Recorded at each
 * charge, per run, beside the ledger in the project's database. Nothing is
 * worked out afterwards: an estimate the record does not account for in full
 * has no stretch.
 */
import type { ProjectDb, ProjectDbTx } from "@mfw/db/client";
import { engineKv } from "@mfw/db/schema";
import { eq } from "drizzle-orm";
import { type EstimateCover, isEstimate } from "./spend-estimate.ts";

const KEY = "spend_rentals";
/** Longer than any budget window: a record not added to since is dropped. */
const KEPT_MS = 62 * 86_400_000;

export interface Rental {
	from: number;
	to: number;
	/** The estimate dollars charged for the time between them. */
	usd: number;
	/** When it was last added to. */
	seen: number;
}
export type Rentals = Record<string, Rental>;

const nanos = (n: number) => Math.round(n * 1e9) / 1e9;

export async function readRentals(
	db: ProjectDb | ProjectDbTx,
): Promise<Rentals> {
	const [row] = await db.select().from(engineKv).where(eq(engineKv.key, KEY));
	return (row?.value ?? {}) as Rentals;
}

/** One charge that added to the estimate of `runId`'s rental, made `now`. */
export async function noteEstimate(
	tx: ProjectDbTx,
	input: {
		runId: string;
		/** When the rental began, and what this charge brought it up to. */
		since: number;
		until: number;
		hourlyUsd: number;
		/** What the ledger held of the rental before, and up to when (null: nothing). */
		booked: number;
		lastBookedAt: number | null;
		/** What this charge added to the estimate. */
		added: number;
		now: number;
	},
): Promise<void> {
	const { since, until, lastBookedAt } = input;
	// The charge is for the time from where the rental had been charged up to.
	// It is for time from the start where nothing had been, or where this price
	// makes more of the earlier time than was booked: part of it is for that.
	const from =
		lastBookedAt === null ||
		isEstimate(
			(input.hourlyUsd * (lastBookedAt - since)) / 3_600_000 - input.booked,
		)
			? since
			: Math.max(since, Math.min(lastBookedAt, until));
	const rentals = await readRentals(tx);
	const prior = rentals[input.runId];
	rentals[input.runId] = {
		from: Math.min(from, prior?.from ?? from),
		to: Math.max(until, prior?.to ?? until),
		usd: nanos((prior?.usd ?? 0) + input.added),
		seen: input.now,
	};
	for (const [runId, rental] of Object.entries(rentals))
		if (input.now - rental.seen > KEPT_MS) delete rentals[runId];
	const value = rentals as Record<string, unknown>;
	await tx
		.insert(engineKv)
		.values({ key: KEY, value, updatedAt: new Date(input.now) })
		.onConflictDoUpdate({
			target: engineKv.key,
			set: { value, updatedAt: new Date(input.now) },
		});
}

/**
 * The stretch of a rental whose estimate in the ledger is `usd`, as counted in
 * the window from `start`; null where the record does not account for all of it.
 */
export function coverOfRental(
	rental: Rental | undefined,
	usd: number,
	start: number,
): EstimateCover | null {
	if (!rental || !(usd - rental.usd <= 1e-6)) return null;
	return { from: rental.from, to: rental.to, earlier: rental.from < start };
}

/**
 * What the estimates of several units were charged for, from the first stretch
 * to the last; null where any of them has none.
 */
export function coverOfAll(
	units: readonly { estimated: number; covers?: EstimateCover | null }[],
): EstimateCover | null {
	let all: EstimateCover | null = null;
	for (const u of units) {
		if (!(u.estimated > 0)) continue;
		if (!u.covers) return null;
		all = all
			? {
					from: Math.min(all.from, u.covers.from),
					to: Math.max(all.to, u.covers.to),
					earlier: all.earlier || u.covers.earlier,
				}
			: u.covers;
	}
	return all;
}
