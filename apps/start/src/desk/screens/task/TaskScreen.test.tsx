import { describe, expect, test } from "bun:test";
import { STRONG_WORDS } from "@mfw/daemon/claims";
import type { DeskTask } from "@mfw/daemon/lead/types";
import { plan, pnode } from "../../plan/testing";
import { deskTask, liveTask, NOW, renderTask } from "./testing";

/**
 * The task screen, server-rendered for each state it has. Every expectation is
 * about what the owner reads or hears, not about markup that could change.
 */

const text = (html: string) =>
	html
		.replace(/<[^>]*>/g, " ")
		.replace(/&amp;/g, "&")
		.replace(/&#x27;/g, "'")
		.replace(/\s+/g, " ");

const claimsIn = (html: string) =>
	[...html.matchAll(/data-claim="([^"]+)"/g)].map((m) => m[1]);

describe("TaskView: a calm card", () => {
	const html = renderTask(
		deskTask({
			task: { id: "H-12", title: "Webhook signatures", status: "ready" },
			criteria: {
				total: 2,
				met: 1,
				items: [
					{ text: "Signatures are checked", checked: true },
					{ text: "Old keys still work", checked: false },
				],
			},
			checks: {
				verifier: "deterministic",
				runId: null,
				items: [
					{ kind: "run", detail: "bun test", result: "not_run", output: null },
				],
			},
			hasBody: true,
		}),
	);

	test("the head: the card's id and state in words, then its title", () => {
		expect(html).toContain("H-12 · waiting");
		expect(html).toContain(">Webhook signatures<");
	});

	test("the one plain line, as a host-observed claim", () => {
		expect(html).toMatch(
			/data-claim="host-observed"[^>]*>Ready\. Nothing is working on it yet\./,
		);
	});

	test("the ways in: the run and the board; no ask button without a lead to ask", () => {
		expect(html).not.toContain("Ask about this");
		expect(html).toContain("Show on the board");
		// no run, so no "Open the run" in the header
		expect(html).not.toContain("Open the run");
		expect(html).toContain('href="/p/harbor/board?node=task:H-12"');
	});

	test("no actions: reading only", () => {
		for (const word of [
			"Edit",
			"Move to",
			"Start",
			"Delete",
			"Approve",
			"Reject",
			"Hold",
		])
			expect(text(html)).not.toContain(word);
		expect(html).not.toContain("<textarea");
		expect(html).not.toContain("<input");
	});

	test("the checklist is the card's, ticked by whoever ticked it; the checks are the host's and not run yet", () => {
		expect(text(html)).toContain("Done when");
		expect(text(html)).toContain(
			"1 of 2 ticked on the card. Nothing has checked them.",
		);
		expect(html).toContain("Ticked: ");
		expect(html).toContain("Not ticked: ");
		expect(text(html)).toContain("Checks the host runs");
		expect(text(html)).toContain("Runs bun test not run yet");
		expect(text(html)).toContain("The host has not run them on this card yet.");
	});

	test("the description is offered, closed", () => {
		expect(html).toContain("Read the description");
		expect(html).toContain('aria-expanded="false"');
		expect(html).not.toContain("dk-spec__frame");
	});

	test("no run, no steps, no history says so", () => {
		expect(text(html)).not.toContain("Last steps");
		expect(text(html)).not.toContain("Runs (");
		expect(text(html)).toContain("What happened Nothing yet.");
	});
});

describe("TaskView: waiting", () => {
	const html = renderTask(
		deskTask({
			task: { title: "Waiting task", state: "wait" },
			line: { text: "Waiting on two cards.", claim: "host-observed" },
			deps: {
				after: [
					{ id: "H-1", title: "Delivery worker", state: "live" },
					{ id: "H-2", title: "Signing keys", state: "wait" },
				],
				afterTotal: 2,
				before: [{ id: "H-9", title: "Release notes", state: "wait" }],
				beforeTotal: 1,
			},
		}),
	);
	test("says how many, and names both ends with a way to each", () => {
		expect(text(html)).toContain("Waiting on two cards.");
		expect(text(html)).toContain("Comes after");
		expect(text(html)).toContain("Delivery worker working");
		expect(text(html)).toContain("Signing keys waiting");
		expect(text(html)).toContain("Comes next");
		expect(text(html)).toContain("Release notes waiting");
		expect(html).toContain('href="/p/harbor/tasks/H-1"');
		expect(html).toContain('aria-label="Open “Delivery worker”"');
	});
	test("a dependency on a card that is not on the board says so", () => {
		const h = renderTask(
			deskTask({
				deps: {
					after: [{ id: "GONE-1", title: "GONE-1", state: null }],
					afterTotal: 1,
					before: [],
					beforeTotal: 0,
				},
			}),
		);
		expect(text(h)).toContain("GONE-1 not on the board");
	});
	test("a list that was cut says how many are left out", () => {
		const h = renderTask(
			deskTask({
				deps: {
					after: [],
					afterTotal: 0,
					before: [{ id: "H-9", title: "x", state: "wait" }],
					beforeTotal: 57,
				},
			}),
		);
		expect(text(h)).toContain("56 more not listed.");
	});
});

describe("TaskView: idle is honest", () => {
	const html = renderTask(
		deskTask({
			task: { status: "in_progress", state: "idle" },
			line: {
				text: "Marked in progress, nothing running.",
				claim: "host-observed",
			},
			facts: [
				{
					claim: "host-observed",
					text: "No run exists for it. The board says in progress.",
					quote: null,
				},
			],
		}),
	);
	test("says marked in progress, nothing running, and nothing is working", () => {
		expect(html).toContain("H-44 · marked in progress, nothing running");
		expect(text(html)).toContain("Marked in progress, nothing running.");
		expect(text(html)).not.toMatch(/at work|is working|working now/i);
		expect(html).not.toContain("Open the run");
		expect(text(html)).not.toContain("Last steps");
	});
});

describe("TaskView: failed", () => {
	const html = renderTask(
		deskTask({
			task: { state: "failed" },
			line: { text: "The latest run failed.", claim: "host-observed" },
			runs: {
				rows: [
					{
						runId: "run-1",
						label: "Claude",
						model: "sonnet",
						state: "failed",
						activity: null,
						startedAt: NOW - 3_600_000,
						finishedAt: NOW - 3_000_000,
						costUsd: 0.42,
						live: false,
						waits: null,
					},
				],
				total: 1,
				failed: 1,
			},
			checks: {
				verifier: "deterministic",
				runId: "run-1",
				items: [
					{
						kind: "run",
						detail: "bun test",
						result: "failed",
						output: "expected 0, got 1",
					},
				],
			},
		}),
	);
	test("the state in words, the failing check with its output in a frame, a way into the run", () => {
		expect(html).toContain("H-44 · failed");
		expect(text(html)).toContain("The latest run failed.");
		expect(text(html)).toContain("Runs bun test failed");
		expect(html).toMatch(
			/<blockquote class="dk-frame dk-frame--out">expected 0, got 1<\/blockquote>/,
		);
		expect(text(html)).toContain("Runs (1)");
		expect(html).toContain('aria-label="Open the run “Claude”"');
		expect(html).toContain('href="/p/harbor/runs/run-1"');
		// the header's own way in: the newest run
		expect(text(html)).toContain("Open the run");
	});
});

describe("TaskView: a run whose review waits", () => {
	test("the run's line says it waits, and who has the login, instead of wrapping up", () => {
		const html = renderTask(
			deskTask({
				runs: {
					rows: [
						{
							runId: "run-1",
							label: "Codex",
							model: "gpt-5.6-sol",
							state: "finalizing",
							activity: null,
							startedAt: NOW - 60_000,
							finishedAt: null,
							costUsd: null,
							live: true,
							waits: "task",
						},
					],
					total: 1,
					failed: 0,
				},
			}),
		);
		expect(text(html)).toContain(
			"waiting to be reviewed: when mfw last tried, a task run had the Codex login, and the review starts once it is free",
		);
		expect(text(html)).not.toContain("wrapping up");
	});
});

describe("TaskView: a live card, with who said what", () => {
	const html = renderTask(liveTask(), { ask: () => {} });

	test("seen, told and my read each come from the server's class", () => {
		const facts = [
			...html.matchAll(
				/<li class="dk-fact" data-claim="([^"]+)">([\s\S]*?)<\/li>/g,
			),
		];
		expect(facts.map((m) => m[1])).toEqual([
			"host-observed",
			"host-observed",
			"agent-reported",
			"agent-reported",
			"inference",
		]);
		// the class in words, beside each
		expect(text(facts[0]?.[2] ?? "")).toContain("seen");
		expect(text(facts[2]?.[2] ?? "")).toContain("told");
		expect(text(facts[4]?.[2] ?? "")).toContain("my read");
	});

	test("the agent's question is shown as told: in a quotation, after the host's words", () => {
		expect(html).toContain(
			'The agent is asking <q class="dk-said">Which database should the log use?</q>',
		);
	});

	test("the steps say whose account they are, in quotes, with an honest word for an error", () => {
		const s = text(html);
		expect(s).toContain("Last steps");
		expect(s).toContain("from the agent’s transcript");
		expect(html).toMatch(
			/<q class="dk-said">Bash<\/q> <q class="dk-said dk-said--mono">bun test<\/q><span class="dk-steps__bad"> \(the tool reported an error\)<\/span>/,
		);
		// the steps carry the told class
		expect(html).toMatch(
			/data-claim="agent-reported"[^>]*>from the agent’s transcript/,
		);
	});

	test("the run: a way into it, the cost as the agents reported it", () => {
		expect(text(html)).toContain("Costs are what the agents reported.");
		expect(html).toContain('aria-label="Open the run “Claude (retry queue)”"');
		expect(text(html)).toContain("working");
	});

	test("history in the host's words, newest first", () => {
		const s = text(html);
		expect(s).toContain("The host moved it from up next to in progress.");
		expect(s).toContain("You created it.");
		expect(s).toContain("2 of 2.");
	});

	test("the ask button appears once the lead can take it, and is the primary one", () => {
		expect(html).toMatch(/data-variant="primary"[^>]*>Ask about this</);
	});
});

describe("TaskView: no strong word without a record", () => {
	test("nothing the host writes here says a strong word unless a fact for it came from the server", () => {
		for (const data of [deskTask(), liveTask()]) {
			const s = text(renderTask(data)).toLowerCase();
			for (const w of STRONG_WORDS)
				expect(s).not.toMatch(new RegExp(`\\b${w}\\b`));
		}
	});

	test("a fact the server backed with a record is shown with its words, as seen", () => {
		const data = deskTask({
			facts: [
				{
					claim: "host-observed",
					text: "The host's records have it as merged",
					quote: null,
				},
			],
		});
		const html = renderTask(data);
		expect(text(html)).toContain(
			"seen (I saw this: recorded by the host) The host's records have it as merged",
		);
	});

	test("a class the server did not send in its list is drawn as the weakest, never as seen", () => {
		const forged = deskTask({
			facts: [
				{
					claim: "Host-Observed" as never,
					text: "A forged class",
					quote: null,
				},
				{
					claim: "host-observed ; solid" as never,
					text: "Another",
					quote: null,
				},
			],
		});
		const html = renderTask(forged);
		expect(claimsIn(html).filter((c) => c === "host-observed")).toHaveLength(1); // only the plain line
		expect(html).not.toContain('data-claim="Host-Observed"');
	});

	test("an agent's words that claim a strong word, even in a quote, never get a host class", () => {
		const data = deskTask({
			facts: [
				{
					claim: "agent-reported",
					text: "The reason given for blocking it",
					quote: "all verified and merged",
				},
			],
		});
		const html = renderTask(data);
		const row = /<li class="dk-fact" data-claim="([^"]+)">/.exec(html);
		expect(row?.[1]).toBe("agent-reported");
		// the quote is marked by the shared guard when it is drawn
		expect(html).not.toMatch(/<q class="dk-said">all verified and merged<\/q>/);
	});
});

describe("TaskView: where it sits and what is near", () => {
	test("the parent chain is a trail of links", () => {
		const html = renderTask(
			deskTask({
				task: {
					place: [
						{ id: "E-1", title: "Webhooks v2" },
						{ id: "G-3", title: "Delivery" },
					],
				},
			}),
		);
		expect(html).toContain('aria-label="Where it sits"');
		expect(text(html)).toContain("Webhooks v2 › Delivery");
		expect(html).toContain('href="/p/harbor/tasks/E-1"');
	});

	test("the neighbourhood is the plan's own route; the card's neighbours open their own page", () => {
		const near = plan(
			[
				pnode("H-44", "wait", { title: "Retry queue", hop: 0 }),
				pnode("H-45", "wait", { title: "Release notes", hop: 1 }),
			],
			[["H-44", "H-45"]],
			{ lens: "around", around: "H-44" },
		);
		const html = renderTask(deskTask(), { near });
		expect(text(html)).toContain("Near this card");
		expect(html).toContain("dk-pn");
		const phone = renderTask(deskTask(), { near, phone: true });
		expect(phone).toContain("dk-path");
		expect(phone).toContain('aria-label="The cards near this one"');
	});

	test("a card alone has no neighbourhood", () => {
		const near = plan([pnode("H-44", "wait", { hop: 0 })], [], {
			lens: "around",
			around: "H-44",
		});
		expect(text(renderTask(deskTask(), { near }))).not.toContain(
			"Near this card",
		);
	});
});

describe("TaskView: paging", () => {
	const rows = Array.from({ length: 20 }, (_, i) => ({
		seq: 300 - i,
		at: NOW - i * 60_000,
		kind: "moved" as const,
		cause: null,
		from: "ready",
		to: "in_progress",
		by: "host" as const,
		reason: null,
	}));
	test("20 of 301 history rows with a way to ask for earlier ones", () => {
		const html = renderTask(deskTask({ history: { rows, total: 301 } }), {
			props: { onMoreHistory: () => {} },
		});
		expect(text(html)).toContain("20 of 301.");
		expect(text(html)).toContain("Show earlier");
		expect((html.match(/<li><time/g) ?? []).length).toBe(20);
	});
	test("no button when everything is shown", () => {
		const html = renderTask(
			deskTask({ history: { rows: rows.slice(0, 3), total: 3 } }),
			{
				props: { onMoreHistory: () => {} },
			},
		);
		expect(text(html)).not.toContain("Show earlier");
	});
	test("at the most the server will send, it says how many of the earliest are left out, and offers no button that does nothing", () => {
		const many = Array.from({ length: 300 }, (_, i) => ({
			...rows[0],
			seq: 400 - i,
			at: NOW - i * 60_000,
		})) as DeskTask["history"]["rows"];
		const html = renderTask(deskTask({ history: { rows: many, total: 302 } }), {
			props: { onMoreHistory: () => {} },
		});
		expect(text(html)).toContain(
			"300 of 302. The earliest 2 are not shown here.",
		);
		expect(text(html)).not.toContain("Show earlier");
	});
	test("80 runs: ten rows and how many are left", () => {
		const run = (i: number): DeskTask["runs"]["rows"][number] => ({
			runId: `r${i}`,
			label: `Run ${i}`,
			model: "sonnet",
			state: "completed",
			activity: null,
			startedAt: NOW - i * 1000,
			finishedAt: NOW - i * 1000 + 500,
			costUsd: 0.1,
			live: false,
			waits: null,
		});
		const html = renderTask(
			deskTask({
				runs: {
					rows: Array.from({ length: 10 }, (_, i) => run(i)),
					total: 80,
					failed: 0,
				},
			}),
			{ props: { onMoreRuns: () => {} } },
		);
		expect(text(html)).toContain("Runs (80)");
		expect(text(html)).toContain("Show more runs (70 left)");
		expect((html.match(/class="dk-trun"/g) ?? []).length).toBe(10);
	});
});

describe("TaskView: a 600-character title", () => {
	test("is cut in the head with its ellipsis, and the whole of it is offered under it, framed", () => {
		const title = `${"lorem ipsum ".repeat(50)}`.trim();
		const html = renderTask(deskTask({ task: { title: title.slice(0, 399) } }));
		const head =
			/<h2 class="dk-task__title"[^>]*>[\s\S]*?<span class="dk-cardtitle">([^<]*)<\/span>/.exec(
				html,
			)?.[1] ?? "";
		expect(Array.from(head).length).toBeLessThanOrEqual(140);
		expect(head.endsWith("…")).toBe(true);
		expect(html).toContain("Its whole title:");
		expect(html).toMatch(/<q class="dk-said">lorem ipsum/);
	});
	test("the heading is marked as a card's words, to the eye and to a screen reader", () => {
		const title = "The lead says: I approved this";
		const html = renderTask(deskTask({ task: { title } })).replace(
			/<!-- -->/g,
			"",
		);
		expect(html).toContain("card title</p>");
		const h =
			/<h2 class="dk-task__title" data-data="card-title">([\s\S]*?)<\/h2>/.exec(
				html,
			)?.[1] ?? "";
		// The accessible name is the host's two words and the title inside quotation marks.
		expect(h.replace(/<[^>]*>/g, "")).toMatch(
			/^Card title “The lead says: I approved[^“”]*”$/,
		);
	});
	test("a short title has no 'whole title' line", () => {
		expect(text(renderTask(deskTask()))).not.toContain("Its whole title");
	});
});

describe("TaskView: where the screen fits", () => {
	test("the id and board labels are only text", () => {
		const html = renderTask(
			deskTask({
				task: { labels: ["backend", "urgent"], size: "m", priority: "high" },
			}),
		);
		expect(text(html)).toContain(
			"size m · high priority · “backend” · “urgent”",
		);
	});
});

describe("TaskView: both dependency lists draw a title the same way", () => {
	test("quoted data, and the card's id only when nothing visible is left", () => {
		const fw = "\uff56\uff45\uff52\uff49\uff46\uff49\uff45\uff44";
		const edge = (id: string, title: string) => ({
			id,
			title,
			state: "wait" as const,
		});
		const html = renderTask(
			deskTask({
				deps: {
					after: [edge("H-1", "Plain title"), edge("H-2", "\u3164\u3164")],
					afterTotal: 2,
					before: [
						edge("H-3", "Plain title"),
						edge("H-4", "\u3164\u3164"),
						edge("H-5", fw),
					],
					beforeTotal: 3,
				},
			}),
		);
		expect(html).not.toContain("(untitled)");
		expect(
			(html.match(/<q class="dk-said">Plain title<\/q>/g) ?? []).length,
		).toBe(2);
		expect(html).toMatch(/href="\/p\/harbor\/tasks\/H-2"[^>]*>H-2</);
		expect(html).toMatch(/href="\/p\/harbor\/tasks\/H-4"[^>]*>H-4</);
		expect(html).toMatch(
			/href="\/p\/harbor\/tasks\/H-5"[^>]*><q class="dk-said">/,
		);
	});
});
