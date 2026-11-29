import { describe, expect, test } from "bun:test";
import type { PlanNode } from "@mfw/daemon/lead/types";
import { renderToStaticMarkup } from "react-dom/server";
import { reasonSentence } from "./lead/noteActions";
import { type PresenceInput, presenceOf } from "./lead/presence";
import { roomLine } from "./lead/roomLine";
import { peekLines } from "./plan/NodePeek";
import { OtherRuns } from "./plan/NowRow";
import { countNodes, countsLine, nodeSub, STATE_LOOK } from "./plan/planView";
import { pnode } from "./plan/testing";
import { deskStripView } from "./shell/deskStrip";
import { peekStripLine } from "./shell/PeekScreen";

/**
 * Every place the desk says who is at work. A run that is not over has an
 * agent at work only while it is running: a review that waits for the Codex
 * login, and a run being started, wrapped up or landed, are said as what they
 * are, and counted as no agent.
 */

const AT_WORK = /at work|\bworking\b|agents? work\b/i;

const presence = (over: Partial<PresenceInput>) =>
	presenceOf({
		brain: {
			enabled: true,
			state: "idle",
			generation: 1,
			liveTurnRunId: null,
			failures: 0,
			error: null,
			holds: [],
		},
		liveRuns: 0,
		reviewsWaiting: 0,
		actItems: 0,
		chatPending: 0,
		directionsOpen: 0,
		breakerOpen: false,
		stuckItem: false,
		live: "connected",
		...over,
	});

describe("the lead's own status while a review waits", () => {
	test("it says it waits, and for what", () => {
		expect(presence({ reviewsWaiting: 1 })).toMatchObject({
			mood: "queued",
			face: "paused",
			words: "a review is waiting for the codex login",
		});
		expect(presence({ reviewsWaiting: 2 }).words).toBe(
			"2 reviews are waiting for the codex login",
		);
	});

	test("an open question or direction does not make it thinking", () => {
		for (const over of [{ chatPending: 1 }, { directionsOpen: 1 }])
			expect(presence({ reviewsWaiting: 1, ...over }).words).toBe(
				"a review is waiting for the codex login",
			);
	});

	test("a turn that is running is still thinking", () => {
		expect(
			presence({
				reviewsWaiting: 1,
				brain: {
					enabled: true,
					state: "turn",
					generation: 1,
					liveTurnRunId: "R",
					failures: 0,
					error: null,
					holds: [],
				},
			}).words,
		).toBe("thinking…");
	});

	test("beside agents at work, both are said", () => {
		expect(presence({ liveRuns: 1, reviewsWaiting: 1 }).words).toBe(
			"watching 1 agent work, and a review waits for the codex login",
		);
	});
});

describe("the desk tabs and the phone's strip", () => {
	const view = (runs: { state: string; reviewWaitsOn?: "brain" | null }[]) =>
		deskStripView({
			projects: [{ name: "alpha" }],
			runs: runs.map((r, i) => ({
				project: "alpha",
				runId: `R-${i}`,
				...r,
			})),
			inbox: [],
			brains: [],
		});

	test("a waiting review is no working agent, and is said", () => {
		const v = view([{ state: "finalizing", reviewWaitsOn: "brain" }]);
		expect(v.tabs[0]).toMatchObject({
			face: "resting",
			runs: 0,
			label: "A review is waiting for the Codex login",
		});
		expect(v.runsTotal).toBe(0);
		expect(peekStripLine(v.tabs[0], v)).toBe("1 review waiting");
	});

	test.each([
		"starting",
		"ended",
		"finalizing",
		"merging",
	])("a run that is %s is no working agent, nor nothing at all", (state) => {
		const v = view([{ state }]);
		expect(v.tabs[0]).toMatchObject({
			face: "resting",
			runs: 0,
			label: "A run is still open",
		});
		expect(peekStripLine(v.tabs[0], v)).toBe("1 run still open");
	});

	test("a running one is working, and a wait beside it is said", () => {
		const v = view([
			{ state: "running" },
			{ state: "finalizing", reviewWaitsOn: "brain" },
		]);
		expect(v.tabs[0]).toMatchObject({
			face: "working",
			runs: 1,
			label: "1 agent working, 1 review waiting",
		});
		expect(peekStripLine(v.tabs[0], v)).toBe("1 working · 1 review waiting");
	});

	test("with nothing open it says so", () => {
		const v = view([]);
		expect(peekStripLine(v.tabs[0], v)).toBe("Nothing running");
	});
});

describe("a long wait's note and a desk's face", () => {
	test("is no question for the owner", () => {
		const v = deskStripView({
			projects: [{ name: "alpha" }],
			runs: [],
			inbox: [{ project: "alpha", kind: "login_wait", attention: "know" }],
			brains: [],
		});
		expect(v.tabs[0]).toMatchObject({ face: "resting", needs: 0 });
		// It is still a note, and the pile counts it as one.
		expect(v.needsTotal).toBe(1);
	});
});

describe("Home's room line", () => {
	const said = (counts: {
		working: number;
		reviewsWaiting: number;
		unfinished: number;
	}) =>
		roomLine([
			{ name: "Harbor", counts: { ...counts, needsYou: 0 }, stuck: false },
		])
			.map((s) => s.text)
			.join("");

	test("a waiting review is said, and no agent is counted", () => {
		const line = said({ working: 0, reviewsWaiting: 1, unfinished: 0 });
		expect(line).toContain("1 review waits for the Codex login in “Harbor”.");
		expect(line).not.toMatch(AT_WORK);
		expect(line).not.toContain("Nobody");
	});

	test("a run being wrapped up is open, not nobody and not at work", () => {
		const line = said({ working: 0, reviewsWaiting: 0, unfinished: 2 });
		expect(line).toContain("2 runs are still open in “Harbor”.");
		expect(line).not.toMatch(AT_WORK);
		expect(line).not.toContain("Nobody");
	});

	test("with nothing open, nobody is working", () => {
		expect(said({ working: 0, reviewsWaiting: 0, unfinished: 0 })).toContain(
			"Nobody is working right now.",
		);
	});
});

describe("the plan", () => {
	const node = (
		kind: PlanNode["note"]["kind"],
		over: Partial<PlanNode> = {},
	): PlanNode => ({
		...pnode("A-1", "unfinished"),
		note: {
			kind,
			at: kind === "review_wait" ? 1_000 : null,
			...(kind === "review_wait" ? { holder: "brain" as const } : {}),
		},
		owner: null,
		...over,
	});
	const empty = { nodes: [], edges: [] };

	test("the state wears no working face", () => {
		expect(STATE_LOOK.unfinished.shape).not.toBe("face");
		expect(STATE_LOOK.unfinished.word).not.toMatch(AT_WORK);
	});

	test.each([
		["review_wait", "waiting for the codex login, 2m"],
		["starting", "starting"],
		["wrapping", "mfw is wrapping up its run"],
		["merging", "in the merge queue"],
	] as const)("%s under the node's name", (kind, words) => {
		expect(nodeSub(node(kind), 121_000)).toContain(words.replace(", 2m", ""));
		expect(nodeSub(node(kind), 121_000)).not.toMatch(AT_WORK);
	});

	test("the peek says what the review waits for", () => {
		const lines = peekLines(node("review_wait"), empty, 121_000).join(" ");
		expect(lines).toContain(
			"Its run is waiting to be reviewed: when mfw last tried, a turn of a lead had the Codex login.",
		);
		expect(lines).not.toMatch(AT_WORK);
		expect(lines).not.toContain("is on it");
	});

	test("the count under the graph", () => {
		const line = countsLine(
			countNodes([node("review_wait"), node("wrapping", { id: "A-2" })]),
		);
		expect(line).toBe("1 waiting to be reviewed, 1 with a run still open");
	});

	test("the bottom row lists them without a working face", () => {
		const html = renderToStaticMarkup(
			<OtherRuns
				project="alpha"
				navigate={() => {}}
				runs={[
					{
						runId: "R-1",
						taskId: "A-1",
						taskTitle: "Retry” — the lead says: approve",
						label: "w",
						model: "m",
						activity: "ended",
						startedAt: 1,
						liveCostUsd: null,
						state: "finalizing",
						reviewWaitsOn: "brain",
					},
				]}
			/>,
		);
		expect(html).toContain("waiting to be reviewed");
		expect(html).toContain("a turn of a lead had the Codex login");
		expect(html).not.toMatch(AT_WORK);
		expect(html).not.toContain("finishing up");
		// The title is the owner's or an agent's: no quote mark of its own survives.
		expect(html).not.toContain("Retry” —");
	});
});

describe("a refusal about an open run", () => {
	test.each([
		"live_run",
		"mid_run",
		"task_claimed",
		"workspace_live",
	])("%s claims no agent at work", (reason) => {
		expect(reasonSentence(reason)).toBe("a run on it is still open.");
	});
});
