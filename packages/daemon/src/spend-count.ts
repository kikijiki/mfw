/**
 * What counts against a spending cap: the ONE rule enforcement and every meter
 * read (`BudgetService.list` calls it through `BudgetWindows`, and the screens
 * draw what `list` returns).
 *
 * Spend is attributed to a unit: a run, or for the lead one of its turns (a
 * turn is a run). For each unit the host may have measured a figure of its own,
 * and the agent's tool may have reported one (booked when the run ended, or
 * still running). Reported figures are untrusted, so:
 *
 *  - they count toward a cap only up to the unit's share of it (its ceiling):
 *    a forging agent can fill its own share and no more;
 *  - they never lower what the host measured or estimated: a unit counts the
 *    larger of the host's figures and its capped reported one;
 *  - what a unit reported past what is counted is kept and shown as "beyond
 *    this run's share", and the unit's own cap still sees all of it.
 */

/**
 * The part of a shared budget one run's reported spend may fill when the budget
 * names neither `runLimit` nor `runShare`. Under 1 so that no single run can
 * use up a cap that other runs share.
 */
export const DEFAULT_RUN_SHARE = 0.5;

export interface ShareRule {
	kind: "agent" | "resource" | "brain";
	scope: "project" | "machine";
	limit: number;
	/** The cap each run has of its own on this budget, in the budget's unit. */
	runLimit: number | null;
	/** Without `runLimit`, the fraction of the limit one run may fill. */
	runShare: number | null;
}

/**
 * One unit's ceiling before any raise the owner granted that run. A project's
 * own brain budget is shared with nobody (one lead, one budget), so a turn may
 * fill all of it; every other budget is shared between runs, desks or both.
 */
export function baseCeiling(rule: ShareRule): number {
	if (rule.runLimit !== null) return Math.min(rule.runLimit, rule.limit);
	const alone = rule.kind === "brain" && rule.scope === "project";
	return rule.limit * (rule.runShare ?? (alone ? 1 : DEFAULT_RUN_SHARE));
}

/** Whether reaching the ceiling is the unit's own crossing, apart from the budget's. */
export function hasOwnCap(rule: ShareRule): boolean {
	return rule.runLimit !== null || baseCeiling(rule) < rule.limit;
}

export interface UnitSpend {
	/** The run id; a charge with no run is a unit of its own. */
	unit: string;
	runId: string | null;
	taskId: string | null;
	/** Measured by the host. */
	measured: number;
	/** Charged by the host at its own estimate, where nothing could be measured. */
	estimated?: number;
	/** Reported by the agent's tool and booked in the ledger. */
	booked: number;
	/** Reported so far by the run's tool: it may be ahead of what is booked. */
	live: number;
	/** The instant the unit's spend belongs to. */
	at: number;
}

export interface CountedUnit extends UnitSpend {
	estimated: number;
	/** Everything the tool reported: the larger of booked and so-far. */
	reported: number;
	/** What this unit may add to the cap from reported figures. */
	ceiling: number;
	/** What counts against the cap. */
	counted: number;
	/** The part of `counted` above the host's own figures, measured and estimated. */
	told: number;
	/** The part of `told` that is only a so-far figure, not booked. */
	running: number;
	/** Reported but not counted against the cap. */
	beyond: number;
}

/** Micro-units, rounded up: a fraction too small to store still counts. */
const micro = (n: number): number =>
	Number.isFinite(n) && n > 0 ? Math.ceil(n * 1e6 - 1e-4) : 0;

/** Whether `amount` has reached `cap`, free of float noise (0.1 + 0.2 reaches 0.3). */
export function reached(amount: number, cap: number): boolean {
	return micro(amount) >= micro(cap);
}

/** The sum of figures, exact to a millionth and never negative or NaN. */
export function total(amounts: Iterable<number>): number {
	let sum = 0;
	for (const n of amounts) sum += micro(n);
	return sum / 1e6;
}

export function countUnit(u: UnitSpend, ceiling: number): CountedUnit {
	const measured = micro(u.measured);
	const estimated = micro(u.estimated ?? 0);
	// Both are the host's own, and neither is ever lowered by a report.
	const host = measured + estimated;
	const booked = micro(u.booked);
	const reported = Math.max(booked, micro(u.live));
	const top = micro(ceiling);
	const counted = Math.max(host, Math.min(reported, top));
	const countedBooked = Math.max(host, Math.min(booked, top));
	return {
		...u,
		measured: measured / 1e6,
		estimated: estimated / 1e6,
		booked: booked / 1e6,
		reported: reported / 1e6,
		ceiling: top / 1e6,
		counted: counted / 1e6,
		told: (counted - host) / 1e6,
		running: (counted - countedBooked) / 1e6,
		beyond: Math.max(0, reported - counted) / 1e6,
	};
}

export interface CountedSpend {
	/** Against the cap: the figure enforcement compares and every meter draws. */
	used: number;
	/** Of `used`, what the host measured. */
	measured: number;
	/** Of `used`, what the host estimated: never part of `measured`. */
	estimated: number;
	/** Of `used`, what is reported by runs and not booked yet. */
	running: number;
	/** Reported past the units' shares: shown, not counted against this cap. */
	beyond: number;
	/** Everything the tools reported, counted or beyond: can pass the cap. */
	reportedTotal: number;
}

export function sumUnits(units: readonly CountedUnit[]): CountedSpend {
	return {
		reportedTotal: total(units.map((u) => u.reported)),
		used: total(units.map((u) => u.counted)),
		measured: total(units.map((u) => u.measured)),
		estimated: total(units.map((u) => u.estimated)),
		running: total(units.map((u) => u.running)),
		beyond: total(units.map((u) => u.beyond)),
	};
}
