/**
 * What mfw says of a Pod it holds for a result, over everything that can be
 * true of it at once. The rules are checked over every combination, so a case
 * nobody thought of cannot break one.
 */
import { describe, expect, test } from "bun:test";
import {
	CAP_HELD,
	CAP_UNLISTED,
	CAP_UNPRICED_HELD,
	describeCap,
	type HeldFacts,
	type HeldLimit,
	heldDeleteRefusal,
	heldDetachAdvice,
	judgeHeld,
	STOP_GRACE_MS,
} from "../src/runpod-held.ts";

const OWNERS: HeldFacts["owner"][] = [
	"working",
	"bringing_back",
	"run_over",
	"waits_for_owner",
	"not_attached",
	"unreadable",
	"no_record",
	"not_asked",
];
const PODS: HeldFacts["pod"][] = [
	"running",
	"stopped",
	"unlisted",
	"gone",
	"unchecked",
];
const UNCHECKED: NonNullable<HeldFacts["unchecked"]>[] = [
	"runpod_off",
	"other_account",
	"listing_failed",
	"not_yet",
];
const LIMITS: HeldLimit[][] = [[], ["runtime"], ["spend", "runtime"], ["caps"]];
const OVER = [0, STOP_GRACE_MS - 1, STOP_GRACE_MS, 72 * 3_600_000];
/** How long this server has watched it past a limit, and been asking. */
const CLOCKS: [watched: number, asked: number | null][] = [
	[0, null],
	[0, 0],
	[STOP_GRACE_MS - 1, STOP_GRACE_MS - 1],
	[STOP_GRACE_MS, null],
	[STOP_GRACE_MS, STOP_GRACE_MS - 1],
	[STOP_GRACE_MS, STOP_GRACE_MS],
];

function* every(): Generator<HeldFacts> {
	for (const owner of OWNERS)
		for (const pod of PODS)
			for (const unchecked of pod === "unchecked" ? UNCHECKED : [null])
				for (const keyMismatch of [false, true])
					for (const limits of LIMITS)
						for (const overForMs of limits.length > 0 ? OVER : [0])
							for (const [watchedForMs, askedForMs] of limits.length > 0
								? CLOCKS
								: [[0, null] as const])
								for (const collectFailed of [false, true])
									for (const gaveUp of [false, true])
										yield {
											owner,
											pod,
											unchecked,
											keyMismatch,
											limits,
											overForMs,
											watchedForMs,
											askedForMs,
											collectFailed,
											gaveUp,
										};
}

/** The facts as one line, so a broken rule names the case and no object. */
const named = (f: HeldFacts) =>
	`${f.owner} ${f.pod}${f.unchecked ? `:${f.unchecked}` : ""}${f.keyMismatch ? " mismatch" : ""} [${f.limits.join(",")}] over ${f.overForMs} watched ${f.watchedForMs} asked ${f.askedForMs}${f.collectFailed ? " collect-failed" : ""}${f.gaveUp ? " gave-up" : ""}`;

const broken = (rule: (f: HeldFacts) => boolean): string[] =>
	[...every()].filter((f) => !rule(f)).map(named);

describe("every combination of what can be true of a held Pod", () => {
	test("there are thousands of them", () => {
		expect([...every()].length).toBeGreaterThan(3_000);
	});

	test("advice to delete always says it destroys what has not come back", () => {
		expect(
			broken((f) => {
				const said = judgeHeld(f);
				if (!said) return true;
				if (/\bdelet/i.test(said.todo) && !/destroys/.test(said.todo))
					return false;
				// What is true now never gives the advice itself.
				return !/delete (it|the Pod) at RunPod|then delete/i.test(said.now);
			}),
		).toEqual([]);
	});

	test("a Pod billing past a limit with no progress asks the owner to act", () => {
		expect(
			broken((f) => {
				const billing = ["running", "stopped", "unchecked"].includes(f.pod);
				if (!billing || f.limits.length === 0 || f.watchedForMs < STOP_GRACE_MS)
					return true;
				const said = judgeHeld(f);
				return said?.state === "act";
			}),
		).toEqual([]);
	});

	// After a restart or time off, mfw has not tried anything yet.
	test("mfw says it got nowhere only after asking for that long itself", () => {
		expect(
			broken((f) => {
				const said = judgeHeld(f);
				if (!said) return true;
				if (!/got nowhere with it/.test(`${said.now} ${said.todo}`))
					return true;
				return (
					f.askedForMs !== null &&
					f.askedForMs >= STOP_GRACE_MS &&
					f.watchedForMs >= STOP_GRACE_MS
				);
			}),
		).toEqual([]);
	});

	test("how long it has been past a limit alone asks nothing of anyone", () => {
		const facts: HeldFacts = {
			owner: "working",
			pod: "running",
			unchecked: null,
			keyMismatch: false,
			limits: ["runtime"],
			overForMs: 9 * 3_600_000,
			watchedForMs: 0,
			askedForMs: null,
			collectFailed: false,
			gaveUp: false,
		};
		const said = judgeHeld(facts);
		expect(said?.state).toBe("working");
		expect(`${said?.now} ${said?.todo}`).not.toMatch(/got nowhere with it/);
		// Watched that long with nothing asked: the owner is, with no claim.
		const watched = judgeHeld({ ...facts, watchedForMs: STOP_GRACE_MS });
		expect(watched?.state).toBe("act");
		expect(watched?.now).toContain("past what it was allowed for 9 hours");
		expect(watched?.now).not.toMatch(/got nowhere/);
	});

	test("one that asks the owner says what to do, and never that nothing is asked", () => {
		expect(
			broken((f) => {
				const said = judgeHeld(f);
				if (said?.state !== "act") return true;
				return (
					said.todo.startsWith("What to do:") &&
					!/nothing is asked/i.test(`${said.now} ${said.todo}`)
				);
			}),
		).toEqual([]);
	});

	test("only a healthy run's Pod, or one whose result is simply on its way, goes unsaid", () => {
		expect(
			broken((f) => {
				if (judgeHeld(f) !== null) return true;
				const fine =
					!f.keyMismatch &&
					f.limits.length === 0 &&
					(f.pod === "running" || f.unchecked === "not_yet");
				return (
					fine &&
					(f.owner === "working" ||
						(f.owner === "bringing_back" && !f.collectFailed && !f.gaveUp))
				);
			}),
		).toEqual([]);
	});

	test("a Pod mfw cannot see the end of cannot be put away while its run goes on", () => {
		expect(
			broken((f) => {
				const said = judgeHeld(f);
				if (!said?.dismissable) return true;
				return (
					said.state === "lost" &&
					(f.owner === "run_over" || f.owner === "no_record")
				);
			}),
		).toEqual([]);
	});

	test("says mfw has not deleted it, or is working on bringing the result back", () => {
		expect(
			broken((f) => {
				const said = judgeHeld(f);
				if (!said || said.state === "working") return true;
				return /not deleted|did not delete|deletes nothing/i.test(said.now);
			}),
		).toEqual([]);
	});

	test("a stop that gets nowhere names how long, and that the agent may still work", () => {
		const said = judgeHeld({
			owner: "working",
			pod: "running",
			unchecked: null,
			keyMismatch: false,
			limits: ["runtime"],
			overForMs: 72 * 3_600_000,
			watchedForMs: 72 * 3_600_000,
			askedForMs: 72 * 3_600_000,
			collectFailed: false,
			gaveUp: false,
		});
		expect(said?.state).toBe("act");
		expect(said?.now).toContain("72 hours");
		expect(said?.now).toContain("may still be working");
		expect(said?.todo).toContain("destroys");
		expect(said?.why).toEqual(["it is past its runtime limit"]);
	});

	test("a project that cannot be attached is asked back before any delete is named", () => {
		const said = judgeHeld({
			owner: "not_attached",
			pod: "running",
			unchecked: null,
			keyMismatch: false,
			limits: [],
			overForMs: 0,
			watchedForMs: 0,
			askedForMs: null,
			collectFailed: false,
			gaveUp: false,
		});
		const todo = said?.todo ?? "";
		expect(todo.indexOf("attach the project")).toBeGreaterThan(-1);
		expect(todo.indexOf("attach the project")).toBeLessThan(
			todo.toLowerCase().indexOf("delet"),
		);
	});
});

/** Words that tell someone to delete or remove a Pod. */
const ADVISES =
	/\b(then delete|delete (it|the Pod|them|one) (at|in)|remove (it|them|what|one))\b/i;

// The desk's card cuts a note's words at 900 characters: a warning at the end
// of a longer one would be cut off it.
test("no judgement is longer than the card shows whole", () => {
	let longest = 0;
	for (const facts of every()) {
		const said = judgeHeld(facts);
		if (said)
			longest = Math.max(longest, said.now.length + said.todo.length + 1);
	}
	for (const problem of [
		CAP_HELD,
		CAP_UNPRICED_HELD,
		CAP_UNLISTED,
		"x".repeat(200),
	])
		longest = Math.max(longest, describeCap(problem).sentence.length);
	expect(longest).toBeGreaterThan(300);
	expect(longest).toBeLessThanOrEqual(900);
});

describe("what is said where a delete or a detach is refused", () => {
	const verdicts = [...every()].map(judgeHeld);

	test.each([
		["a refused delete", heldDeleteRefusal],
		["a refused detach", heldDetachAdvice],
	])("%s advises deleting only with what that destroys", (_what, say) => {
		const bare = new Set(
			verdicts
				.map(say)
				.filter((text) => ADVISES.test(text) && !/destroys/.test(text)),
		);
		expect([...bare]).toEqual([]);
	});

	test("of a healthy run's Pod, neither names deleting it as something to do", () => {
		expect(heldDeleteRefusal(null)).not.toMatch(ADVISES);
		expect(heldDeleteRefusal(null)).toContain("Nothing is asked of you");
		expect(heldDetachAdvice(null)).toBe("Detach once mfw has the result.");
	});

	test("while mfw is on it or cannot tell, a detach is only asked to wait", () => {
		for (const said of verdicts)
			if (said?.state === "working" || said?.state === "unsure")
				expect(heldDetachAdvice(said)).toBe("Detach once mfw has the result.");
	});

	test.each([
		CAP_HELD,
		CAP_UNPRICED_HELD,
		CAP_UNLISTED,
	])("a cap that only kept Pods are over asks nothing of its own: %s", (problem) => {
		for (const others of [0, 1, 7]) {
			const said = describeCap(problem, others);
			expect(said.asks).toBe(false);
			expect(said.sentence).not.toMatch(ADVISES);
			expect(said.sentence).not.toMatch(/delet\w* (it|the Pods?) at|need you/i);
			// It says nothing of removing a Pod, so nothing of what that would do.
			expect(said.sentence).not.toMatch(/remov|would be|within|enough/i);
			expect(said.sentence).toMatch(/^The RunPod account/);
			expect(said.sentence).not.toContain("..");
		}
	});

	test("the count of other Pods is a fact, said only where kept Pods hold the account over", () => {
		expect(describeCap(CAP_HELD, 1).sentence).toContain(
			"As of RunPod's latest listing, 1 Pod that mfw has no record of renting counts toward the caps too.",
		);
		expect(describeCap(CAP_HELD, 3).sentence).toContain(
			"3 Pods that mfw has no record of renting count toward the caps too.",
		);
		for (const problem of [CAP_UNPRICED_HELD, CAP_UNLISTED, "another"])
			expect(describeCap(problem, 3)).toEqual(describeCap(problem));
		expect(describeCap(CAP_HELD, 0)).toEqual(describeCap(CAP_HELD));
	});

	// The card's box for it holds about ten lines on a phone: a longer one is
	// cut off until the box is scrolled. The one with no count is seen to fit.
	test("with the count it is no longer than one seen to fit", () => {
		expect(describeCap(CAP_HELD, 999).sentence.length).toBeLessThanOrEqual(
			describeCap(CAP_HELD).sentence.length,
		);
	});

	test("any other cap problem asks, warns, and leaves kept Pods to their notes", () => {
		const said = describeCap("some other cap problem");
		expect(said.asks).toBe(true);
		expect(said.sentence).toContain(
			"Removing a Pod destroys whatever is on it",
		);
		expect(said.sentence).toContain(
			"Leave a Pod that mfw keeps for a run's result unless that Pod's own note says otherwise",
		);
	});
});
