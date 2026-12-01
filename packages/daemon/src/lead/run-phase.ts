/**
 * What the desk may say of a run that has not ended. Only a running run has an
 * agent at work. Before that the host is starting it; after it the host is
 * wrapping it up or landing it, and a review it cannot start yet is a wait.
 * Every count and sentence about "at work" asks here, in the daemon and in the
 * browser, so this imports nothing at run time.
 */

import type { CodexLoginHolder, MfwEvent } from "@mfw/core/events";

/** In the order a card with several open runs says them. */
const OPEN_RUN_PHASES = [
	"working",
	"review_wait",
	"stuck",
	"starting",
	"merging",
	"wrapping",
] as const;
export type OpenRunPhase = (typeof OPEN_RUN_PHASES)[number];

/**
 * The events after which a run may be in another phase. Every screen that says
 * a phase reads again on each of them, so each live list is built from this one.
 */
export const RUN_PHASE_EVENTS = [
	"run.started",
	"run.state_changed",
	"run.waiting",
	"run.wait_over",
	// A landing that was refused: it may now keep failing.
	"merge.deferred",
] as const satisfies readonly MfwEvent["type"][];

/**
 * The phase of one open run. `waits` is whether the host holds a record that
 * its review waits for the login; it counts only while the run is finalizing
 * (the caller reads it for such runs alone). `stuck` is whether its landing
 * keeps failing (`landing-block.ts`): it is then never said to be queued.
 */
export function runPhase(run: {
	state: string;
	waits?: unknown;
	stuck?: boolean;
}): OpenRunPhase {
	switch (run.state) {
		case "running":
			return "working";
		case "starting":
			return "starting";
		case "merging":
			return run.stuck ? "stuck" : "merging";
		case "finalizing":
			return run.waits ? "review_wait" : "wrapping";
		default:
			return "wrapping";
	}
}

/** The run a card with these open runs speaks of, and its phase; null for none. */
export function leadingRun<
	R extends { state: string; waits?: unknown; stuck?: boolean },
>(runs: readonly R[]): { phase: OpenRunPhase; run: R } | null {
	for (const phase of OPEN_RUN_PHASES) {
		const run = runs.find((r) => runPhase(r) === phase);
		if (run) return { phase, run };
	}
	return null;
}

/** Who has the Codex login, in the host's words: one for each kind there is. */
export const LOGIN_HOLDER: Record<CodexLoginHolder, string> = {
	task: "A task run",
	repair: "A repair run",
	brain: "A turn of a lead",
	reviewer: "A review",
	agent: "Another agent run",
	login: "A sign-in at your terminal",
	migrate: "A login move at your terminal",
	refresh: "A template update at your terminal",
	leftover: "A process left over from an earlier run",
	record: "A holder mfw cannot name",
};

/** The same, inside a sentence. */
export function holderInSentence(holder: CodexLoginHolder): string {
	const who = LOGIN_HOLDER[holder];
	return `${who.charAt(0).toLowerCase()}${who.slice(1)}`;
}

/**
 * Who had the login when mfw last tried to start something that waits for it.
 * Said in the past: it is what the record holds, whatever has happened since.
 */
export const lastTried = (holder: CodexLoginHolder): string =>
	holder === "record"
		? "when mfw last tried, it could not give anyone the Codex login: only you can fix that"
		: `when mfw last tried, ${holderInSentence(holder)} had the Codex login`;

/** What such a wait is for, to end "it runs once …"; `free` names the usual end. */
export const waitedFor = (holder: CodexLoginHolder, free: string): string =>
	holder === "record" ? "that is fixed" : free;

/**
 * How long a wait for the login goes on before a note about it is put among
 * the owner's notes. The wait itself has no limit.
 */
export const LOGIN_WAIT_NOTE_MS = 15 * 60_000;
