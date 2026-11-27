import { PULSE_COUNT_MAX, type Pulse } from "@mfw/daemon/lead/pulse";

/**
 * The desk's copy of the pulse: counts of host-recorded events per key, in
 * ABSOLUTE bucket slots (`floor(ts / bucketMs)`, the same slots `lead.pulse`
 * uses), so the server's read and the live channel's events land in the same
 * cells. Seeded by `lead.pulse`, then appended to by each real event.
 *
 * Bounded: at most `buckets` cells per key (older slots are dropped on write)
 * and at most `maxKeys` keys (the least recently touched key is evicted).
 * It holds numbers only, never a string an agent wrote.
 */

export const SERIES_BUCKET_MS = 30_000;
export const SERIES_BUCKETS = 24;
export const SERIES_MAX_KEYS = 256;
const CELL_MAX = PULSE_COUNT_MAX;

/** Keys: `run:<id>`, `task:<id>`, and `total` (everything, once). */
export const runKey = (id: string) => `run:${id}`;
export const taskKey = (id: string) => `task:${id}`;
export const TOTAL_KEY = "total";

/** Adds series bucket by bucket (the pulse of several desks): a cell never passes the cap it travels under. */
export function sumCounts(
	all: readonly (readonly number[])[],
	buckets: number = SERIES_BUCKETS,
): number[] {
	return Array.from({ length: buckets }, (_, i) =>
		Math.min(
			CELL_MAX,
			all.reduce((a, c) => a + (c[i] ?? 0), 0),
		),
	);
}

export class PulseSeries {
	private readonly keys = new Map<string, Map<number, number>>();
	private readonly versions = new Map<string, number>();

	constructor(
		readonly bucketMs: number = SERIES_BUCKET_MS,
		readonly buckets: number = SERIES_BUCKETS,
		private readonly maxKeys: number = SERIES_MAX_KEYS,
	) {}

	slotOf(ts: number): number {
		return Math.floor(ts / this.bucketMs);
	}

	/** One real event, in the slot of its own timestamp. */
	record(key: string, ts: number): void {
		if (!Number.isFinite(ts)) return;
		const slot = this.slotOf(ts);
		const cells = this.touch(key);
		cells.set(slot, Math.min((cells.get(slot) ?? 0) + 1, CELL_MAX));
		this.prune(cells, slot);
		this.bump(key);
	}

	/** The newest `buckets` cells ending at `endSlot`, oldest first; zeros where nothing happened. */
	counts(key: string, endSlot: number): number[] {
		const cells = this.keys.get(key);
		return Array.from(
			{ length: this.buckets },
			(_, i) => cells?.get(endSlot - (this.buckets - 1) + i) ?? 0,
		);
	}

	/** Bumps when the key's cells change: what a subscriber compares. */
	version(key: string): number {
		return this.versions.get(key) ?? 0;
	}

	/**
	 * Takes the server's read. The server has every event up to `p.now`, so its
	 * cells replace ours except in the last slot, where an event the live
	 * channel delivered after the read may be ours alone: the larger one wins.
	 * Returns the keys whose cells changed.
	 */
	seed(p: Pulse): string[] {
		if (p.bucketMs !== this.bucketMs) return [];
		const changed: string[] = [];
		const first = p.endSlot - p.buckets + 1;
		const put = (key: string, counts: readonly number[]) => {
			const cells = this.touch(key);
			let moved = false;
			for (let i = 0; i < p.buckets; i++) {
				const slot = first + i;
				const server = counts[i] ?? 0;
				const mine = cells.get(slot) ?? 0;
				const next = slot === p.endSlot ? Math.max(server, mine) : server;
				if (next === mine) continue;
				moved = true;
				if (next === 0) cells.delete(slot);
				else cells.set(slot, next);
			}
			if (moved) {
				this.bump(key);
				changed.push(key);
			}
		};
		put(TOTAL_KEY, p.total);
		for (const r of p.runs) put(runKey(r.runId), r.counts);
		for (const t of p.tasks) put(taskKey(t.taskId), t.counts);
		return changed;
	}

	get size(): number {
		return this.keys.size;
	}

	private touch(key: string): Map<number, number> {
		let cells = this.keys.get(key);
		if (cells) {
			// most recently touched goes last
			this.keys.delete(key);
		} else {
			cells = new Map();
			while (this.keys.size >= this.maxKeys) {
				const oldest = this.keys.keys().next().value;
				if (oldest === undefined) break;
				this.keys.delete(oldest);
			}
		}
		this.keys.set(key, cells);
		return cells;
	}

	private prune(cells: Map<number, number>, newest: number): void {
		const floor = newest - this.buckets * 2;
		for (const k of cells.keys()) if (k <= floor) cells.delete(k);
	}

	private bump(key: string): void {
		this.versions.set(key, (this.versions.get(key) ?? 0) + 1);
		if (this.versions.size > this.maxKeys * 2) {
			for (const k of this.versions.keys()) {
				if (!this.keys.has(k)) this.versions.delete(k);
			}
		}
	}
}
