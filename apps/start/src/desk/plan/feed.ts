import type { LiveEnvelope } from "../../lib/live";
import { BeatMapper } from "./beats";

/** What the feed calls when the host says something about this desk's plan. */
export interface PlanSinks {
	project: string;
	/** Ripple this task's node. */
	beat: (taskId: string) => void;
	/** Play the landing ring on this task's node. */
	land: (taskId: string) => void;
	/** A run did something: count it in the activity strip. */
	strip: (runId: string, ts: number) => void;
	/** Read the plan again (already batched). */
	refetch: () => void;
}

export interface Timers {
	set: (fn: () => void, ms: number) => unknown;
	clear: (id: unknown) => void;
}

const REAL: Timers = {
	set: (fn, ms) => setTimeout(fn, ms),
	clear: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
};

/** Plan reads are batched over this long: a burst of events is one read. */
export const REFETCH_MS = 300;

/**
 * The plan's subscription to the live channel, kept OUT of React's render so a
 * re-render can never disturb it. The screen holds one for its lifetime,
 * assigns the latest `sinks` on every render, and attaches it once to the
 * channel's stable `onEnvelope`; the pending read is cleared only on detach.
 */
export class PlanFeed {
	private readonly mapper = new BeatMapper();
	private timer: unknown = null;

	constructor(
		public sinks: PlanSinks,
		private readonly timers: Timers = REAL,
	) {}

	attach(onEnvelope: (l: (e: LiveEnvelope) => void) => () => void): () => void {
		const off = onEnvelope((env) => this.handle(env));
		return () => {
			off();
			if (this.timer !== null) this.timers.clear(this.timer);
			this.timer = null;
		};
	}

	private handle({ project, event }: LiveEnvelope): void {
		const s = this.sinks;
		if (project !== s.project) return;
		const r = this.mapper.react(event);
		if (r.beat) s.beat(r.beat);
		if (r.land) s.land(r.land);
		if (r.run) s.strip(r.run, event.ts);
		if (r.refetch && this.timer === null)
			this.timer = this.timers.set(() => {
				this.timer = null;
				this.sinks.refetch();
			}, REFETCH_MS);
	}
}
