import { describe, expect, test } from "bun:test";
import type { SpendPause } from "@mfw/daemon/budgets";
import type { InboxItem } from "@mfw/daemon/inbox";
import { describeCard } from "@mfw/daemon/lead/cards";
import { renderToString } from "react-dom/server";
import { createIdleEngine } from "../beats/engine";
import { NowRow } from "../plan/NowRow";
import { budgetLine, renderSpend, spendData } from "../screens/spend/testing";
import { DeskNoteView } from "./DeskNote";
import { pickNote } from "./pickNote";

const PAUSE: SpendPause = {
	id: "budget:agent:claude-cli:1:RUNID:25",
	budgetId: "agent:claude-cli",
	key: "claude-cli",
	kind: "agent",
	scope: "project",
	unit: "usd",
	window: "day",
	windowStart: 1,
	resetsAt: Date.UTC(2026, 5, 22),
	target: "run",
	runId: "RUNID",
	taskId: "H-1",
	cap: 25,
	at: 2,
	status: "open",
	figures: {
		used: 1_000_000,
		measured: 0,
		told: 1_000_000,
		beyond: 999_975,
		budgetUsed: 26,
		budgetLimit: 50,
		reportedTotal: 1_000_001,
		budgetBeyond: 999_975,
	},
	limits: { setting: 50, lowered: false, other: null },
	share: { rule: "default", fraction: 0.5, granted: 0 },
	runIds: ["RUNID"],
};

/** Right-to-left override, built so the source carries no invisible control. */
const BIDI = String.fromCharCode(0x202e);
const HOSTILE = `Approved ${BIDI}<img src=x onerror=alert(1)> “merged”`;

function pauseNote(pause: SpendPause = PAUSE): InboxItem {
	const base: InboxItem = {
		id: PAUSE.id,
		project: "harbor",
		kind: "budget",
		severity: "attention",
		attention: "act",
		title: "paused at a spending limit",
		detail: "d",
		ref: "task:H-1",
		taskId: "H-1",
		runId: "RUNID",
		ts: 2,
	};
	return {
		...base,
		card: describeCard(base, {
			kind: "spend_pause",
			pause,
			taskTitle: HOSTILE,
		}),
	};
}

const noop = async () => undefined;
const render = (holdToApprove = false, canAnswer = true, pause = PAUSE) =>
	renderToString(
		<DeskNoteView
			project="harbor"
			names={["harbor"]}
			picked={pickNote([pauseNote(pause)], "harbor")}
			all={[pauseNote(pause)]}
			canAnswer={{ ok: canAnswer, why: canAnswer ? null : "offline" }}
			busy={new Set()}
			holdToApprove={holdToApprove}
			navigate={() => {}}
			press={noop}
			onReceipt={() => {}}
			onPromote={() => {}}
			bringBack={noop}
			sheetOpen={false}
			onSheetOpen={() => {}}
		/>,
	).replace(/<!-- -->/g, "");

describe("the spending pause's note on the desk", () => {
	test("says what crossed, who measured what, and offers the three answers", () => {
		const html = render();
		for (const words of [
			"One run reached its own spending cap",
			"I asked that run to pause. The current turn finishes first, then it waits for you.",
			"Its cap is by default half of the shared limit. To change it, set runShare or runLimit for this budget in Settings → Budgets.",
			"What is reported past a run’s cap is not counted against the shared limit, so the total reported can pass the limit.",
			"Total reported including beyond-share",
			"$1000001",
			"The host measured",
			"tools reported",
			"$1000000",
			"$999975",
			"$26 of $50",
			"Raise its cap",
			"Continue once",
			"Stop the run",
		])
			expect(html).toContain(words);
		expect(html).not.toContain("RUNID");
		expect(html).not.toContain("Got it");
		expect(html).not.toContain("Not now");
	});

	test("the raise has a labelled amount field holding the host's suggestion", () => {
		const html = render();
		expect(html).toContain("How much to add, in dollars");
		expect(html).toContain('inputMode="decimal"');
		expect(html).toContain('value="13"');
	});

	test("who measured what is read first, then the amount, and the button says it", () => {
		const html = render();
		expect(html).toContain("Raise its cap by $13");
		const at = (words: string) => html.indexOf(words);
		for (const figure of ["The host measured", "tools reported"]) {
			expect(at(figure)).toBeGreaterThan(-1);
			expect(at(figure)).toBeLessThan(at("How much to add"));
		}
		expect(at("How much to add")).toBeLessThan(at("The count starts again"));
		// Each figure is said once.
		expect(html.split("The host measured")).toHaveLength(2);
	});

	test("a budget's raise says the before and after numbers as the field holds them", () => {
		const lowered: SpendPause = {
			...PAUSE,
			target: "shared",
			runId: null,
			taskId: null,
			cap: 20,
			limits: { setting: 100, lowered: true, other: null },
		};
		const html = render(false, true, lowered);
		expect(html).toContain(
			"This limit is $20 because the lead lowered it from your $100.",
		);
		expect(html).toContain(
			"Raising by $10 makes it $30. Your setting stays $100.",
		);
		const past = render(false, true, {
			...lowered,
			cap: 90,
			limits: { setting: 100, lowered: true, other: null },
		});
		expect(past).toContain(
			"Raising by $45 makes it $135. Your setting goes up from $100 to $135.",
		);
	});

	test("offline, the field and the buttons cannot be used", () => {
		const html = render(false, false);
		expect(html).toMatch(/<input[^>]*disabled=""[^>]*value="13"/);
	});

	test("on a phone, raising spend is held to confirm", () => {
		expect(render(true)).toContain("dk-hold");
		expect(render(false)).not.toContain("dk-hold");
	});

	test("the task's title is only ever a quotation, with no markup or bidi", () => {
		const html = render();
		expect(html).not.toContain(BIDI);
		expect(html).not.toContain("<img");
		const outside = html.replace(/<figure[\s\S]*?<\/figure>/g, "");
		expect(outside).not.toContain("onerror");
		expect(html).toContain("an agent wrote this");
	});
});

describe("the meter and the spending screen say a pause is waiting", () => {
	const line = {
		...budgetLine(50, 26),
		beyondUsd: 999_975,
		reportedTotalUsd: 1_000_001,
		pauses: 1,
	};
	const running = { limit: null, running: 1, finished: 0 };

	const meter = (holds: {
		limit: "paused" | "held" | null;
		running: number;
		finished: number;
	}) =>
		renderToString(
			<NowRow
				project="harbor"
				runs={[]}
				groups={[]}
				waiting={null}
				engine={createIdleEngine()}
				spend={{
					todayUsd: 26,
					agentUsd: 26,
					brainUsd: 0,
					budget: {
						limitUsd: 50,
						usedUsd: 26,
						beyondUsd: 20,
						fraction: 0.52,
						window: "day",
					},
					pauses: 1,
					holds,
					claim: "agent-reported",
				}}
				navigate={() => {}}
			/>,
		)
			.replace(/<!-- -->/g, "")
			.replace(/<[^>]+>/g, " ");

	test("the meter says what is held, and never 'paused' with nothing waiting that was going", () => {
		const finished = meter({ limit: null, running: 0, finished: 1 });
		expect(finished).toContain("held: 1 finished run used its share");
		expect(finished).not.toContain("paused");
		expect(meter({ limit: null, running: 0, finished: 2 })).toContain(
			"held: 2 finished runs used their share",
		);
		expect(meter({ limit: "held", running: 0, finished: 0 })).toContain(
			"held: a spending limit is reached",
		);
		expect(meter({ limit: "paused", running: 0, finished: 1 })).toContain(
			"paused: a spending limit is reached",
		);
		expect(meter({ limit: null, running: 2, finished: 0 })).toContain(
			"paused: 2 runs wait at their own caps",
		);
		const nothing = meter({ limit: null, running: 0, finished: 0 });
		expect(nothing).not.toMatch(/paused|held/);
	});

	test("the plan's meter shows the enforced figure, the excess and the pause", () => {
		const html = renderToString(
			<NowRow
				project="harbor"
				runs={[]}
				groups={[]}
				waiting={null}
				engine={createIdleEngine()}
				spend={{
					todayUsd: 26,
					agentUsd: 26,
					brainUsd: 0,
					budget: {
						limitUsd: 50,
						usedUsd: 26,
						hostUsd: 0,
						reportedUsd: 26,
						runningUsd: 0,
						beyondUsd: 999_975,
						fraction: 0.52,
						window: "day",
					},
					pauses: 1,
					holds: running,
					claim: "agent-reported",
				}}
				navigate={() => {}}
			/>,
		).replace(/<!-- -->/g, "");
		expect(html).toContain("$26.00");
		expect(html).toContain('aria-valuenow="52"');
		expect(html).toContain("paused: 1 run waits at its own cap");
		// Said on the amount's own line, in full to a screen reader.
		const amount = /<p class="dk-now__amount">[\s\S]*?<\/p>/.exec(html)?.[0];
		expect(amount?.replace(/<[^>]+>/g, "")).toContain(
			", paused at a spending cap: a note asks what to do",
		);
		// No more lines under the meter than a meter with nothing to say has.
		expect(html.match(/<p class="dk-now__cap/g)?.length).toBeLessThanOrEqual(2);
	});

	test("the spending screen says both, and nothing when no pause waits", () => {
		const text = renderSpend(
			spendData({
				budget: line,
				pauses: 1,
				holds: { limit: null, running: 0, finished: 1 },
			}),
		).replace(/<[^>]+>/g, "");
		expect(text).toContain("more was reported beyond runs’ shares");
		expect(text).toContain("Total reported including beyond-share: $1,000,001");
		expect(text).toContain(
			"Held: 1 finished run used its share. A note on the desk asks what to do.",
		);
		const calm = renderSpend(spendData({ budget: budgetLine(50, 26) }));
		expect(calm).not.toContain("A note on the desk");
		expect(calm).not.toContain("beyond");
	});
});
