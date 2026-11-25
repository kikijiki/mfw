import { describe, expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import { NodePeek, peekLines } from "./NodePeek";
import { NOW, nineCards, plan, pnode } from "./testing";

describe("peekLines: the card in plain words, from host facts", () => {
	const p = nineCards();
	const node = (id: string) =>
		p.nodes.find((n) => n.id === id) as (typeof p.nodes)[number];

	test("a working card: how long, who, and what it waits on", () => {
		expect(peekLines(node("H-3"), p, NOW)).toEqual([
			"Working, 38m.",
			"“Agent H-3” (“claude-opus”) is on it.",
		]);
	});

	test("a card that needs you says there is a note", () => {
		const l = peekLines(node("H-5"), p, NOW);
		expect(l[0]).toBe(
			"This one needs you. There is a note for it on your desk.",
		);
		expect(l).toContain("It waits on “Retry queue”.");
	});

	test("idle: the board says in progress, the host knows of no run", () => {
		const l = peekLines(node("H-9"), p, NOW).join(" ");
		expect(l).toContain("knows of no run");
		expect(l).toContain("nothing is working on it");
		expect(l).not.toContain("is on it.");
		expect(l.toLowerCase()).not.toContain("working,");
	});

	test("a failed card says the last run failed and none is running", () => {
		expect(peekLines(node("H-4"), p, NOW)[0]).toBe(
			"The last run on it failed, and none is running now.",
		);
	});

	test("a landed card has no wait", () => {
		const l = peekLines(node("H-2"), p, NOW);
		expect(l.join(" ")).not.toContain("waits on");
		expect(l[0]).toMatch(/^Landed 7h ago\.$/);
	});

	test("prerequisites that are not drawn are counted, not named", () => {
		const n = pnode("a", "wait", { hiddenDeps: 3 });
		expect(peekLines(n, plan([n]), NOW)).toContain(
			"3 more cards it waits on are not drawn here.",
		);
	});

	test("no strong word is said on the client's own authority", () => {
		const all = p.nodes
			.flatMap((n) => peekLines(n, p, NOW))
			.join(" ")
			.toLowerCase();
		for (const w of [
			"verified",
			"merged",
			"deployed",
			"healthy",
			"passing",
			"fixed",
		])
			expect(all).not.toContain(w);
	});
});

describe("NodePeek", () => {
	const p = nineCards();
	const render = (id: string, ask?: () => void) =>
		renderToString(
			<NodePeek
				plan={p}
				node={p.nodes.find((n) => n.id === id) as never}
				anchor={{ current: { getBoundingClientRect: () => new DOMRect() } }}
				project="harbor"
				now={NOW}
				navigate={() => {}}
				onClose={() => {}}
				onAsk={ask}
				portal={false}
			/>,
		).replace(/<!-- -->/g, "");

	test("title, state in words, who is on it, and the ways in", () => {
		const html = render("H-3");
		expect(html).toContain("Retry queue");
		expect(html).toContain("working");
		expect(html).toContain(
			`<q class="dk-said">Agent H-3</q> (<q class="dk-said">claude-opus</q>) is on it.`,
		);
		// links go through the desk's link builder: the task, the run, the board
		expect(html).toMatch(/href="[^"]*\/tasks\/H-3"/);
		expect(html).toMatch(/href="[^"]*\/runs\/run-H-3"/);
		expect(html).toContain("Open on the board");
		expect(html).toContain("Watch the agent");
	});

	test("a card with no run has no 'Watch the agent'", () => {
		expect(render("H-9")).not.toContain("Watch the agent");
	});

	test("'Ask about this' only when there is somewhere to send it", () => {
		expect(render("H-3")).not.toContain("Ask about this");
		expect(render("H-3", () => {})).toContain("Ask about this");
	});

	test("a title with markup is escaped", () => {
		const evil = pnode("X-1", "wait", { title: "<script>alert(1)</script>" });
		const html = renderToString(
			<NodePeek
				plan={plan([evil])}
				node={evil}
				anchor={{ current: { getBoundingClientRect: () => new DOMRect() } }}
				project="harbor"
				now={NOW}
				navigate={() => {}}
				onClose={() => {}}
				portal={false}
			/>,
		);
		expect(html).not.toContain("<script>alert");
		expect(html).toContain("scriptalert(1)/script");
	});
});
