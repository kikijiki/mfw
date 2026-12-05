/**
 * Pure draft logic for the Budgets section (no React): one editable budget as
 * strings, its validation into the `budgets.set` input, and the one-line
 * "spent of limit" reading of a `budgets.list` row.
 */

import { isEstimate, ofItEstimated } from "@mfw/daemon/spend-estimate";

export type BudgetKind = "agent" | "resource" | "brain";
export type BudgetScope = "project" | "machine";
export type BudgetUnit = "usd" | "tokens" | "slot_hours";

export const BUDGET_WINDOWS = ["hour", "day", "week", "month"] as const;
export const BUDGET_UNITS: readonly BudgetUnit[] = [
	"usd",
	"tokens",
	"slot_hours",
];

/** The fields of a `budgets.list` row the draft needs. */
export interface BudgetRowLike {
	kind: BudgetKind;
	scope: BudgetScope;
	key: string;
	window: string;
	unit: BudgetUnit;
	limit: number;
	warnAt: number | null;
	/** The cap each run has of its own on this budget, if set. */
	runLimit: number | null;
	/** The share of the limit one run's reports may fill, if set. */
	runShare: number | null;
	used: number;
	/** Of `used`, mfw's estimate: RunPod listed no price. */
	estimated?: number;
	fraction: number;
	phase: "ok" | "warned" | "exhausted";
	windowResetsAt: number;
}

export interface BudgetDraft {
	scope: BudgetScope;
	kind: BudgetKind;
	key: string;
	window: string;
	unit: BudgetUnit;
	limit: string;
	/** Percent (1..100) or empty for no warning. */
	warnPercent: string;
	/** Each run's own cap in the budget's unit, or empty. */
	runLimit: string;
	/** Percent (1..100) of the limit one run may fill, or empty for the default. */
	runSharePercent: string;
}

export interface BudgetSetInput {
	scope: BudgetScope;
	kind: BudgetKind;
	key: string;
	entry: {
		window: string;
		limitUsd?: number;
		limitTokens?: number;
		limitSlotHours?: number;
		warnAt?: number;
		runLimit?: number;
		runShare?: number;
	};
}

export function blankDraft(kind: BudgetKind = "resource"): BudgetDraft {
	return {
		scope: "project",
		kind,
		key: kind === "brain" ? "brain" : "",
		window: "month",
		unit: kind === "agent" ? "tokens" : "usd",
		limit: "",
		warnPercent: "80",
		runLimit: "",
		runSharePercent: "",
	};
}

export function draftOf(row: BudgetRowLike): BudgetDraft {
	return {
		scope: row.scope,
		kind: row.kind,
		key: row.key,
		window: row.window,
		unit: row.unit,
		limit: String(row.limit),
		warnPercent:
			row.warnAt === null ? "" : String(Math.round(row.warnAt * 100)),
		runLimit: row.runLimit === null ? "" : String(row.runLimit),
		runSharePercent:
			row.runShare === null ? "" : String(Math.round(row.runShare * 100)),
	};
}

const WINDOW = /^(?:hour|day|week|month|[1-9][0-9]{0,3}[mhd])$/;
const KEY = /^[A-Za-z0-9._:@*-]{1,80}$/;

/** The `budgets.set` input for a draft; throws a sentence naming what to fix. */
export function validateBudgetDraft(draft: BudgetDraft): BudgetSetInput {
	const key = draft.kind === "brain" ? "brain" : draft.key.trim();
	if (!KEY.test(key)) {
		throw new Error(
			draft.kind === "agent"
				? "Account must be a provider key such as claude-cli or codex-cli@openrouter"
				: "Resource must be a key such as runpod:main or host:build-box (a trailing * matches a prefix)",
		);
	}
	const window = draft.window.trim();
	if (!WINDOW.test(window)) {
		throw new Error(
			"Window must be hour, day, week, month, or like 5h, 12h, 7d",
		);
	}
	const limit = Number(draft.limit);
	if (!Number.isFinite(limit) || limit <= 0) {
		throw new Error("Limit must be greater than zero");
	}
	if (draft.unit === "tokens" && !Number.isInteger(limit)) {
		throw new Error("A token limit must be a whole number");
	}
	let warnAt: number | undefined;
	if (draft.warnPercent.trim() !== "") {
		const pct = Number(draft.warnPercent);
		if (!Number.isFinite(pct) || pct <= 0 || pct > 100) {
			throw new Error("Warn at must be between 1 and 100 percent");
		}
		warnAt = pct / 100;
	}
	let runLimit: number | undefined;
	if (draft.runLimit.trim() !== "") {
		runLimit = Number(draft.runLimit);
		if (!Number.isFinite(runLimit) || runLimit <= 0) {
			throw new Error("Each run's cap must be greater than zero, or empty");
		}
	}
	let runShare: number | undefined;
	if (draft.runSharePercent.trim() !== "") {
		const pct = Number(draft.runSharePercent);
		if (!Number.isFinite(pct) || pct <= 0 || pct > 100) {
			throw new Error("One run's share must be between 1 and 100 percent");
		}
		runShare = pct / 100;
	}
	const unitField =
		draft.unit === "usd"
			? { limitUsd: limit }
			: draft.unit === "tokens"
				? { limitTokens: limit }
				: { limitSlotHours: limit };
	return {
		scope: draft.scope,
		kind: draft.kind,
		key,
		entry: {
			window,
			...unitField,
			...(warnAt === undefined ? {} : { warnAt }),
			...(runLimit === undefined ? {} : { runLimit }),
			...(runShare === undefined ? {} : { runShare }),
		},
	};
}

export function formatAmount(n: number, unit: BudgetUnit): string {
	if (unit === "usd") return `$${n.toFixed(2)}`;
	if (unit === "slot_hours") return `${n.toFixed(1)} slot-h`;
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M tokens`;
	if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k tokens`;
	return `${Math.round(n)} tokens`;
}

/** "$110.00 of $100.00 (110%)", with any estimate in it named. */
export function spendReading(row: BudgetRowLike): string {
	const pct = Math.round(row.fraction * 100);
	const estimate = isEstimate(row.estimated)
		? `, ${ofItEstimated(formatAmount(row.estimated, row.unit))}`
		: "";
	return `${formatAmount(row.used, row.unit)} of ${formatAmount(row.limit, row.unit)} (${pct}%)${estimate}`;
}

export type BudgetTone = "ok" | "warn" | "critical";

export function budgetTone(row: Pick<BudgetRowLike, "phase">): BudgetTone {
	return row.phase === "exhausted"
		? "critical"
		: row.phase === "warned"
			? "warn"
			: "ok";
}

/** What reaching the limit does for this kind, as the panel's one-line consequence. */
export function consequenceOf(row: Pick<BudgetRowLike, "kind">): string {
	switch (row.kind) {
		case "agent":
			return "At the limit new work on this account waits, runs using it pause after their current step, and a note asks you what to do.";
		case "brain":
			return "At the limit the lead pauses between turns and a note asks you what to do.";
		case "resource":
			return "At the limit new work on it waits, runs using it pause after their current step, and a note asks you what to do.";
	}
}

/** Bar width as a 0..100 integer, clamped. */
export function barPercent(row: Pick<BudgetRowLike, "fraction">): number {
	return Math.max(0, Math.min(100, Math.round(row.fraction * 100)));
}
