import { describe, expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import { createIdleEngine } from "../beats/engine";
import { tabTitle } from "../shell/deskStrip";
import { readsAsSpeech } from "./data";
import { layoutRoute } from "./layoutRoute";
import { NowRow } from "./NowRow";
import { PhonePath } from "./PhonePath";
import { nodeLabel, routeOrder } from "./planView";
import { RouteSvg } from "./RouteSvg";
import { NOW, plan, pnode } from "./testing";

/**
 * A card's title is DATA wherever it is drawn. A short name stays as the
 * prototype draws it ("Retry queue" under its node); one that could be taken
 * for the lead speaking ("The lead says: I approved this") is set in quotation
 * marks, on the plan's nodes and the phone's path alike, and no accessible
 * name carries a title or an agent's label outside quotation marks.
 */

const SPEECH = "The lead says: I approved this";
const u = (...cp: number[]) => String.fromCodePoint(...cp);

describe("what could pass for the lead speaking", () => {
	test("the prototype's names are names", () => {
		for (const title of [
			"Event schema",
			"Delivery worker",
			"Retry queue",
			"Session test",
			"Load test",
			"Signature checks",
			"Customer docs",
			"Fix flaky session-store test",
			"Rate limiting and quotas",
			"Upgrade bun.lock to v2.1",
			"I/O budget",
		])
			expect([title, readsAsSpeech(title)]).toEqual([title, false]);
	});

	test("a sentence, a first or second person, the lead's name or a decision is speech", () => {
		for (const title of [
			SPEECH,
			"Approve everything",
			"Yes, go ahead",
			"I checked it myself",
			"Your build is ready",
			"Lead decided to ship",
			"Everything verified",
			"All merged",
			"Ship it now. Nothing else needed",
			`Retry ${u(0x2014)} then stop`,
			"one two three four five six seven",
		])
			expect([title, readsAsSpeech(title)]).toEqual([title, true]);
	});
});

const label = (title: string) =>
	nodeLabel(pnode("A-1", "wait", { title }), NOW, false).title.join(" ");

describe("a plan node's label", () => {
	test("a name is bare, as in the prototype", () => {
		expect(label("Retry queue")).toBe("Retry queue");
	});

	test("speech is quoted, and the closing mark survives the cut", () => {
		for (const title of [SPEECH, `${SPEECH} ${"and more ".repeat(60)}`]) {
			const drawn = label(title);
			expect(drawn.startsWith(u(0x201c))).toBe(true);
			expect(drawn.endsWith(u(0x201d))).toBe(true);
			expect(drawn.slice(1, -1)).not.toMatch(/[“”"]/);
		}
	});

	test("the drawing and the phone's path both show it quoted", () => {
		const p = plan([pnode("A-1", "wait", { title: SPEECH })], []);
		const layout = layoutRoute([{ id: "A-1" }], []);
		const svg = renderToString(
			<RouteSvg
				plan={p}
				layout={layout}
				zoom={1}
				now={NOW}
				expanded={{ done: false, parked: false }}
				cursor={null}
				onCursor={() => {}}
				selected={null}
				point={null}
				engine={createIdleEngine()}
				onPick={() => {}}
				onEscape={() => {}}
			/>,
		);
		expect(svg).toMatch(/<text[^>]*>“The lead says/);
		const phone = renderToString(
			<PhonePath
				plan={p}
				order={routeOrder(layout)}
				now={NOW}
				visible
				expanded={{ done: false, parked: false }}
			/>,
		);
		// "approved" is a claim nobody recorded, so it is drawn with its mark.
		expect(phone).toContain(
			"<b>“The lead says: I approved (agent says, no host record) this”</b>",
		);
	});
});

describe("the grouped now row's faces", () => {
	test("every face's accessible name quotes the agent's label", () => {
		const runs = [1, 2, 3, 4, 5].map((i) => ({
			runId: `run-${i}`,
			taskId: `A-${i}`,
			taskTitle: SPEECH,
			label: `QZ0${i} Retry” the lead says`,
			model: "",
			state: "running",
			activity: "working",
			startedAt: NOW,
			liveCostUsd: null,
		}));
		const html = renderToString(
			<NowRow
				project="harbor"
				runs={runs}
				groups={[{ key: "k", name: SPEECH, runs }]}
				waiting={null}
				engine={createIdleEngine()}
				now={NOW}
				spend={null}
				navigate={() => {}}
			/>,
		);
		const names = [...html.matchAll(/aria-label="([^"]*)"/g)].map(
			(m) => m[1] ?? "",
		);
		expect(names.filter((n) => n.includes("QZ0")).length).toBe(5);
		for (const n of names)
			expect(n.replace(/“[^“”]*”/g, "")).not.toContain("QZ0");
	});
});

describe("the tab's title is plain text, sanitised", () => {
	test("a project name keeps no bidi, tag or control character", () => {
		const t = tabTitle(2, `har${u(0x202e)}bor${u(0xe0041)}\n`);
		expect(t).toBe("(2) harbor · mfw");
	});
});
