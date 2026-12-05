/**
 * What mfw says of a RunPod Pod it holds because a run's result may be only on
 * it. This is the one place that decides it: the desk's note, Home, the RunPod
 * page and the notes' urgency all come from `judgeHeld`, and what refuses a
 * delete or a detach takes its words from here. Wording about deleting a Pod
 * anywhere else is listed and checked by `pod-delete-words.test.ts`.
 *
 * It is given only what is true on mfw's latest look, so nothing it says can be
 * left over from an earlier one. Its rules, each checked over every
 * combination of facts (`runpod-held-judge.test.ts`):
 *
 * - advice to delete a Pod always says that this destroys what the run did
 *   there and has not reached this machine;
 * - a Pod billing past a limit or cap, with nothing getting anywhere, asks the
 *   owner to act;
 * - mfw says it got nowhere only after it has itself been asking that long;
 * - only a healthy run's Pod, or one whose result is simply on its way, is not
 *   mentioned.
 */

/** Why a Pod is past what it was allowed. */
export type HeldLimit = "runtime" | "spend" | "policy" | "caps";

/**
 * How long mfw's own stop and collection of a Pod past a limit is given before
 * the owner is asked: of the time mfw has watched it past one, whichever server
 * did the watching.
 */
export const STOP_GRACE_MS = 15 * 60_000;

/**
 * How long RunPod has to go on not listing a held Pod before mfw takes it as
 * gone. One listing that misses it concludes nothing.
 */
export const UNLISTED_CONFIRM_MS = 10 * 60_000;
/**
 * The most one look adds to a time mfw counts (listings that miss a Pod, a Pod
 * watched past a limit, a run asked to stop), whatever the time since the look
 * before: a clock that jumped (a sleeping host, a stopped server) is not time
 * in which mfw saw or did anything.
 */
export const LOOK_STEP_MS = 5 * 60_000;

/** How the run of a held Pod stands, as its project says on the latest look. */
export type HeldOwnerNow =
	/** The run goes on. */
	| "working"
	/** The run ended and mfw is bringing its result back. */
	| "bringing_back"
	/** The run has stopped without its result. */
	| "run_over"
	/** mfw leaves the run alone until the owner acts. */
	| "waits_for_owner"
	/** The run's project is not attached. */
	| "not_attached"
	/** The project is attached and its records could not be read just now. */
	| "unreadable"
	/** No attached project records the run any more. */
	| "no_record"
	/** There was nothing to ask. */
	| "not_asked";

/** How the Pod stands on the latest look at RunPod. */
export type HeldPodNow =
	| "running"
	| "stopped"
	/** The latest listing missed it, not yet long enough to conclude anything. */
	| "unlisted"
	/** RunPod has gone on not listing it. */
	| "gone"
	/** mfw has no latest look: see `unchecked`. */
	| "unchecked";

export interface HeldFacts {
	owner: HeldOwnerNow;
	pod: HeldPodNow;
	/** Why mfw has no look at the Pod, when `pod` is `unchecked`. */
	unchecked:
		| "runpod_off"
		| "other_account"
		| "listing_failed"
		| "not_yet"
		| null;
	/** The Pod does not carry the SSH key mfw made for it. */
	keyMismatch: boolean;
	/** The limits and caps it is past right now. */
	limits: readonly HeldLimit[];
	/** The spend limit is passed by mfw's estimate: no price is listed. */
	spendEstimated?: boolean;
	/** For how long it has been past one, or 0, by its dates and limits. */
	overForMs: number;
	/**
	 * For how long mfw has watched it past one, or 0: what its looks cover, on
	 * record, so a restart does not start it over (`LOOK_STEP_MS`).
	 */
	watchedForMs: number;
	/**
	 * For how long this server's own requests that its run stop cover, or null
	 * where it has made none.
	 */
	askedForMs: number | null;
	/** A try at bringing the result back has failed. */
	collectFailed: boolean;
	/** mfw has stopped trying to bring it back. */
	gaveUp: boolean;
}

export interface HeldVerdict {
	/**
	 * `act`: nothing more happens without the owner. `working`: mfw is on it.
	 * `unsure`: mfw cannot tell just now, and looks again. `lost`: RunPod no
	 * longer has it.
	 */
	state: "act" | "working" | "unsure" | "lost";
	/** What is true now. Gives no advice. */
	now: string;
	/** What the owner is asked to do, or that nothing is asked. */
	todo: string;
	/** Why it is past what it was allowed. */
	why: string[];
	/** Only a loss that nothing is still working on may be put away. */
	dismissable: boolean;
}

const LIMIT_WORDS: Record<HeldLimit, string> = {
	runtime: "it is past its runtime limit",
	spend: "it is past its spend limit",
	policy: "the current RunPod policy no longer allows it",
	caps: "the account is over its hard caps",
};

/** Said wherever deleting a run's Pod is advised, or a command for it given. */
export const DESTROYS =
	"Deleting it destroys whatever the run did there that has not reached this machine.";
/** Said wherever removing a Pod mfw knows no run of is advised. */
export const LOOK_BEFORE_REMOVING =
	"Removing a Pod destroys whatever is on it, so first make sure nothing still needs it.";
/** Why a held Pod cannot be deleted from mfw. */
export const HELD_KEPT =
	"mfw keeps this Pod while a run's result may be only on it, and will not delete it.";
/** Of a held Pod recorded as gone: there is no Pod that mfw can be keeping. */
export const HELD_GONE =
	"RunPod no longer lists this Pod. If it lists it again, mfw takes it back.";
/** The refusal itself, with no advice: it may be saved and read much later. */
export const HELD_REFUSAL =
	"mfw will not delete this Pod: a run's result may be only on it.";

/** The refusal of the owner's own click, with what is true and asked now. */
export const heldDeleteRefusal = (verdict: HeldVerdict | null): string =>
	verdict
		? `${HELD_REFUSAL} ${verdict.now} ${verdict.todo}`
		: `${HELD_REFUSAL} Nothing is asked of you: mfw deletes the Pod itself once it has brought the result back.`;

/** What a refused detach adds, from what is true of the Pod now. */
export const heldDetachAdvice = (verdict: HeldVerdict | null): string =>
	verdict && (verdict.state === "act" || verdict.state === "lost")
		? `${verdict.now} ${verdict.todo}`
		: "Detach once mfw has the result.";

/**
 * The account over its caps with only Pods kept for a result left to act on.
 * Each has its own judgement, so this asks nothing of its own.
 */
export const CAP_HELD =
	"the RunPod account is over its hard caps, and mfw does not delete a Pod while a run's result may be only on it, so the caps are not being enforced against those";
export const CAP_UNPRICED_HELD =
	"a RunPod Pod kept for a run's result has no trustworthy price, so the spend cap cannot be enforced in full";

/**
 * Over a cap only with a kept Pod counted that RunPod's latest listing left
 * out: it may be there and billing, or gone.
 */
export const CAP_UNLISTED =
	"the RunPod account may be over its hard caps: a Pod kept for a run's result was left out of RunPod's latest listing and may still be running, so it counts at its last listed price. mfw rents no Pod over the caps meanwhile, and deletes none on that count";

/**
 * How many Pods mfw has no record of renting count toward the caps beside the
 * kept ones. A count and no more: what removing any would do is never said.
 */
const unrentedFact = (pods: number): string =>
	`As of RunPod's latest listing, ${pods === 1 ? "1 Pod that mfw has no record of renting counts" : `${pods} Pods that mfw has no record of renting count`} toward the caps too.`;

/**
 * The desk's note of caps that are not being enforced. `unrented` is how many
 * Pods of the latest listing mfw has no record of renting.
 */
export function describeCap(
	problem: string,
	unrented = 0,
): {
	sentence: string;
	/** Whether it asks the owner to act. */
	asks: boolean;
} {
	// Short, so that all of it is in sight on a phone. Where to look for what a
	// kept Pod asks is said beside it.
	if (problem === CAP_HELD && unrented > 0)
		return {
			sentence: `The RunPod account is over its hard caps, and mfw deletes no Pod while a run's result may be only on it. ${unrentedFact(unrented)}`,
			asks: false,
		};
	if (problem === CAP_UNLISTED)
		return {
			sentence: `${problem.charAt(0).toUpperCase()}${problem.slice(1)}. What is asked of you about such a Pod, if anything, is said in its own note, on Home and on the RunPod page.`,
			asks: false,
		};
	if (problem === CAP_HELD || problem === CAP_UNPRICED_HELD)
		return {
			sentence: `The RunPod account's hard caps are not being enforced in full: ${problem}. What is asked of you about such a Pod, if anything, is said in its own note, on Home and on the RunPod page.`,
			asks: false,
		};
	return {
		sentence: `The RunPod account's hard caps need you: ${problem}. Look at the account's Pods in the RunPod console. Leave a Pod that mfw keeps for a run's result unless that Pod's own note says otherwise. ${LOOK_BEFORE_REMOVING}`,
		asks: true,
	};
}

const TAKE_THEN_DELETE = `get what you need off the Pod yourself, then delete it at RunPod. ${DESTROYS}`;
const NOT_DELETED =
	"mfw has not deleted it, and RunPod bills for it until it is deleted.";

const ago = (ms: number): string => {
	const minutes = Math.floor(ms / 60_000);
	if (minutes < 120) return `${minutes} minutes`;
	const hours = Math.floor(minutes / 60);
	return `${hours} hours`;
};

const usd = (value: number) => `$${value.toFixed(2)}`;

/**
 * A held Pod's price and what it has cost, with the limits it is past. Of one
 * that is `gone`, the sum is not said to be still running.
 */
export function describeHeldCost(pod: {
	hourlyUsd: number | null;
	spentUsd: number | null;
	spendLimitUsd: number | null;
	runtimeLimitMinutes: number | null;
	overSpend: boolean;
	overRuntime: boolean;
	verdict?: Pick<HeldVerdict, "state">;
}): string {
	if (pod.hourlyUsd === null) return "its price is not known";
	const until =
		pod.verdict?.state === "lost"
			? "until RunPod stopped listing it"
			: "so far";
	const soFar =
		pod.spentUsd === null ? "" : `, about ${usd(pod.spentUsd)} ${until}`;
	const over = [
		...(pod.overSpend && pod.spendLimitUsd !== null
			? [`past this run's spend limit of ${usd(pod.spendLimitUsd)}`]
			: []),
		...(pod.overRuntime && pod.runtimeLimitMinutes !== null
			? [`past its runtime limit of ${pod.runtimeLimitMinutes} minutes`]
			: []),
	];
	return `${usd(pod.hourlyUsd)} an hour${soFar}${over.length > 0 ? `; ${over.join(" and ")}` : ""}`;
}

export function judgeHeld(facts: HeldFacts): HeldVerdict | null {
	const why = facts.limits.map((limit) =>
		limit === "spend" && facts.spendEstimated
			? `by mfw's estimate, ${LIMIT_WORDS.spend}`
			: LIMIT_WORDS[limit],
	);
	const over = facts.limits.length > 0;
	/** Watched past a limit for longer than mfw's own way out is given. */
	const stuck = over && facts.watchedForMs >= STOP_GRACE_MS;
	const tried =
		facts.askedForMs !== null && facts.askedForMs >= STOP_GRACE_MS
			? ` mfw has been asking its run to stop for ${ago(facts.askedForMs)}, and has got nowhere with it.`
			: "";
	const past = stuck
		? ` It has been past what it was allowed for ${ago(Math.max(facts.overForMs, facts.watchedForMs))}.${tried}`
		: "";
	const say = (
		state: HeldVerdict["state"],
		now: string,
		todo: string,
		dismissable = false,
	): HeldVerdict => ({ state, now, todo, why, dismissable });
	const act = (now: string, todo: string) =>
		say("act", `${now}${past}`, `What to do: ${todo}`);
	/** `unsure` until it is past a limit for too long: then the owner is asked. */
	const unsure = (now: string, todo: string, ifStuck: string) =>
		stuck ? act(now, ifStuck) : say("unsure", now, todo);

	if (facts.pod === "gone")
		return say(
			"lost",
			"RunPod no longer lists a Pod that a run's result may have been only on. mfw did not delete it, and did not bring that result back. If RunPod lists it again, mfw takes it back.",
			"Look in the RunPod console. If you removed it after taking what you needed, nothing more is to be done.",
			facts.owner === "run_over" || facts.owner === "no_record",
		);

	if (facts.pod === "unlisted")
		return say(
			"unsure",
			`RunPod's latest listing did not include this Pod. mfw has not deleted it, and keeps its record of it and its SSH key. If RunPod goes on not listing it for ${ago(UNLISTED_CONFIRM_MS)}, mfw takes it as gone, and takes it back if it is listed again.`,
			"Nothing is asked of you yet.",
		);

	if (facts.pod === "unchecked") {
		const healthy =
			facts.owner === "working" ||
			(facts.owner === "bringing_back" &&
				!facts.collectFailed &&
				!facts.gaveUp);
		if (facts.unchecked === "runpod_off" || facts.unchecked === "other_account")
			return act(
				facts.unchecked === "runpod_off"
					? "RunPod is turned off in mfw's configuration while a run's result may be only on this Pod. mfw is not checking it and cannot bring the result back. It has not deleted it, and it may be running and billing."
					: "This Pod was rented on a RunPod account that mfw is not set up for now. mfw is not checking it and cannot bring the result back. It has not deleted it, and it may be running and billing.",
				`${facts.unchecked === "runpod_off" ? "turn RunPod back on, so that mfw can go on" : "set mfw up for that account again, so that it can go on"}. If you will not, ${TAKE_THEN_DELETE}`,
			);
		if (facts.unchecked === "not_yet" && healthy && !over) {
			if (!facts.keyMismatch) return null;
		}
		return unsure(
			facts.unchecked === "listing_failed"
				? "mfw could not list RunPod's Pods on its latest try, so it cannot say how this Pod is now. It has not deleted it, and the Pod may be billing."
				: "mfw has not listed RunPod's Pods since it started, so it cannot say how this Pod is now. It has not deleted it, and the Pod may be billing.",
			"Nothing is asked of you yet: mfw asks RunPod again by itself.",
			`look at the Pod in the RunPod console. To stop the billing without mfw, ${TAKE_THEN_DELETE}`,
		);
	}

	if (facts.pod === "stopped")
		return act(
			`RunPod reports this Pod stopped, so mfw cannot bring the run's result back from it as it is. ${NOT_DELETED}`,
			`look at it in the RunPod console. To keep the work, get it off the Pod before anything else: once you have what you need, delete it at RunPod. ${DESTROYS}`,
		);

	if (facts.keyMismatch)
		return act(
			`This Pod does not carry the SSH key mfw made for it, so mfw will not connect to it. ${NOT_DELETED}`,
			TAKE_THEN_DELETE,
		);

	switch (facts.owner) {
		case "working":
		case "bringing_back": {
			const back = facts.owner === "bringing_back";
			if (back && facts.gaveUp)
				return act(
					`mfw asked for the run's result several times, could not get it, and has stopped asking. ${NOT_DELETED}`,
					TAKE_THEN_DELETE,
				);
			if (!over)
				return back && facts.collectFailed
					? say(
							"working",
							"A run's result has not come back from this Pod yet. mfw is still asking for it, and deletes nothing until it has it. RunPod bills for the Pod meanwhile.",
							"Nothing is asked of you now.",
						)
					: null;
			if (!stuck)
				return say(
					"working",
					"This Pod is past what it was allowed, so mfw stops the run to bring its result back. It deletes nothing before it has it, and RunPod bills for the Pod meanwhile.",
					"Nothing is asked of you now. mfw says so here if it gets nowhere.",
				);
			return act(
				back
					? `The run's result has not come back from this Pod. ${NOT_DELETED}`
					: `The run has not stopped, and its result is not back. The agent may still be working there. ${NOT_DELETED}`,
				`look at the run, and at the Pod in the RunPod console. To stop the billing now, ${TAKE_THEN_DELETE}`,
			);
		}
		case "run_over":
			return act(
				`The run has stopped, and its result was never brought back from this Pod. ${NOT_DELETED}`,
				TAKE_THEN_DELETE,
			);
		case "waits_for_owner":
			return act(
				`This Pod's run waits for you: it was set up for another folder, or mfw stopped tracking it. ${NOT_DELETED}`,
				`settle the run on its desk first. If the Pod is to go, ${TAKE_THEN_DELETE}`,
			);
		case "not_attached":
			return act(
				`The project of this Pod's run is not attached, so mfw cannot bring the result back now. ${NOT_DELETED}`,
				`attach the project again, or fix what stops it attaching, and mfw goes on. If you will not, ${TAKE_THEN_DELETE}`,
			);
		case "no_record":
			return act(
				`No attached project records this Pod's run any more, so mfw cannot bring the result back. ${NOT_DELETED}`,
				TAKE_THEN_DELETE,
			);
		case "unreadable":
		case "not_asked":
			return unsure(
				"mfw could not read this run's project on its latest look, so it cannot say how the run stands. It has not deleted the Pod, which RunPod bills for.",
				"Nothing is asked of you yet: mfw looks again by itself.",
				`find out why mfw cannot read the project. To stop the billing without mfw, ${TAKE_THEN_DELETE}`,
			);
	}
}
