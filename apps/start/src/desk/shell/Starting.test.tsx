/**
 * What the owner sees while the server is still checking the projects, and how
 * an open desk comes to know it. A project's name is the owner's, and why one
 * did not open can repeat the repository's words: both appear only in quotes.
 */

import { describe, expect, test } from "bun:test";
import type { AppRouter } from "@mfw/api";
import type { StartingView } from "@mfw/daemon/boot-progress";
import { type DeskNotice, unopenedNotice } from "@mfw/daemon/desk-notices";
import { PLAIN } from "@mfw/daemon/lead/plain-errors";
import { createTRPCClient, TRPCClientError, type TRPCLink } from "@trpc/client";
import { observable } from "@trpc/server/observable";
import { renderToString } from "react-dom/server";
import {
	HAS_INVISIBLE,
	hasQuote,
	hostileString,
	mulberry32,
	points,
	unmarked,
} from "../../../../../packages/daemon/test/support/hostile";
import {
	isStillStarting,
	onStillStarting,
	readStarting,
	startingLink,
	watchStarting,
} from "../../lib/starting";
import { deskError, noteError, talkError } from "../lead/deskError";
import { StartingGate } from "./StartingGate";
import { StartingScreen, StartingStrip } from "./StartingScreen";

const project = (
	name: string,
	over: Partial<StartingView["projects"][number]> = {},
): StartingView["projects"][number] => ({
	name,
	state: "waiting",
	opening: false,
	seconds: null,
	notice: null,
	...over,
});

const view = (over: Partial<StartingView> = {}): StartingView => ({
	stage: "checking",
	seconds: 95,
	projects: [
		project("alpha", { state: "checked", seconds: 2 }),
		project("beta", {
			state: "failed",
			seconds: 1,
			notice: unopenedNotice("beta", new Error("no such thing")),
		}),
		project("gamma", { state: "checking", seconds: 91 }),
		project("delta"),
	],
	...over,
});

const unescapeHtml = (s: string) =>
	s
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&#x27;/g, "'")
		.replace(/&amp;/g, "&");
const plain = (html: string) =>
	unescapeHtml(
		html
			.replace(/<!-- -->/g, "")
			.replace(/<[^>]+>/g, " ")
			.replace(/\s+/g, " "),
	).trim();
const render = (v: StartingView | null) =>
	renderToString(<StartingScreen view={v} />);
/** One project's row, by the order boot checks them in. */
const rows = (html: string) =>
	[...html.matchAll(/<li[^>]*data-state="[^"]*"[^>]*>(.*?)<\/li>/gs)].map((m) =>
		plain(m[1] ?? ""),
	);

describe("the starting screen", () => {
	test("each project says where its own check stands and for how long", () => {
		const [alpha, beta, gamma, delta] = rows(render(view()));
		expect(alpha).toBe("alpha Checked in 2s. It opens with the others.");
		expect(beta).toStartWith("beta Did not open.");
		expect(gamma).toBe(
			"gamma Checking its repository and large-file stores, 1m 31s so far",
		);
		expect(delta).toBe("delta Waiting its turn");
		const opening = render(
			view({
				projects: [
					project("gamma", { state: "checking", opening: true, seconds: 5 }),
				],
			}),
		);
		expect(rows(opening)[0]).toBe(
			"gamma Opening its board and records, 5s so far",
		);
		// Under a second is not "in 0s".
		const quick = render(
			view({ projects: [project("a", { state: "checked", seconds: 0 })] }),
		);
		expect(rows(quick)[0]).toBe("a Checked. It opens with the others.");
	});

	test("a project that did not open shows its reason and the way out", () => {
		const beta = rows(render(view()))[1] ?? "";
		const notice = view().projects[1]?.notice as DeskNotice;
		expect(beta).toContain(notice.message);
		expect(beta).toContain(notice.consequence);
		expect(beta).toContain("“no such thing”");
	});

	test("it says what is held back, and what to do about a check that never ends", () => {
		const text = plain(render(view()));
		expect(text).toContain("I’m still checking your projects");
		expect(text).toContain(
			"Until every project has been looked at I start nothing new, merge nothing and show nothing new about any of them.",
		);
		expect(text).toContain("Anything left running from before this start");
		expect(text).toContain("take that project out of config.json");
		expect(text).toContain("1m 35s since the start");
		// Once all have been looked at, no check is left to give up on.
		const finishing = plain(render(view({ stage: "finishing" })));
		expect(finishing).toContain("picking up what was in flight");
		expect(finishing).not.toContain("config.json");
		// By then the opened projects start working one by one: no such promise.
		expect(finishing).not.toContain("start nothing new");
		expect(finishing).not.toContain("still checking");
		expect(finishing).toContain("start working as I get to them");
	});

	test("before the first answer it claims nothing about any project", () => {
		const html = render(null);
		expect(rows(html)).toEqual([]);
		expect(plain(html)).toContain("I’m still checking your projects");
		expect(html).not.toContain("config.json");
	});

	test("the host's own sentences assert nothing nobody checked", () => {
		for (const stage of ["preparing", "checking", "finishing"] as const) {
			const html = render(
				view({
					stage,
					projects: [project("a", { state: "checked", seconds: 1 })],
				}),
			);
			expect(unmarked(plain(html))).toBe(false);
		}
	});

	test("hostile names and reasons stay inside their quotes", () => {
		const rand = mulberry32(20261202);
		const allowed = new Set(
			"main div section h1 p ol ul li q span strong dl dt dd svg circle ellipse rect g path".split(
				" ",
			),
		);
		for (let round = 0; round < 400; round++) {
			const where = `round ${round}`;
			const name = `${hostileString(rand)}n`;
			const said = hostileString(rand);
			const html = render(
				view({
					projects: [
						project(name, { state: "checking", seconds: 1 }),
						project(name, {
							state: "failed",
							seconds: 1,
							notice: unopenedNotice(name, new Error(said)),
						}),
					],
				}),
			);
			for (const m of html.matchAll(/<([a-zA-Z][\w-]*)/g))
				expect(allowed.has(m[1] ?? ""), `${where}: <${m[1]}>`).toBe(true);
			for (const m of html.matchAll(/>([^<]+)</g))
				expect(unescapeHtml(m[1] ?? ""), where).not.toMatch(HAS_INVISIBLE);
			const names = [...html.matchAll(/<q[^>]*>(.*?)<\/q>/gs)].map((m) =>
				unescapeHtml((m[1] ?? "").replace(/<!-- -->/g, "")),
			);
			expect(names.length, where).toBe(2);
			for (const quoted of names) {
				expect(hasQuote(quoted), `${where}: ${quoted}`).toBe(false);
				expect(points(quoted), where).toBeLessThanOrEqual(120);
			}
			// A name appears nowhere else, in no label either.
			expect(html, where).not.toMatch(/aria-label="[^"]*n"/);
		}
	});
});

describe("the strip over a desk that is already open", () => {
	const strip = (v: StartingView | null, gone = false) =>
		renderToString(<StartingStrip view={v} gone={gone} />);
	/** What is read without opening it. */
	const shut = (html: string) =>
		plain(/<summary[^>]*>(.*?)<\/summary>/s.exec(html)?.[1] ?? "");

	test("shut, it says mfw is starting and what it is checking now", () => {
		const html = strip(view());
		expect(shut(html)).toContain("I’m still checking your projects");
		expect(shut(html)).toContain(
			"gamma Checking its repository and large-file stores, 1m 31s so far",
		);
		expect(html).toMatch(/<q[^>]*>gamma<\/q>/);
		expect(shut(strip(view({ stage: "preparing" })))).toContain(
			"reading this machine’s own records",
		);
		const finishing = strip(view({ stage: "finishing" }));
		expect(shut(finishing)).toContain("I’m getting your desk ready");
		expect(shut(finishing)).toContain("picking up what was in flight");
		expect(finishing).not.toContain("config.json");
	});

	test("inside it, the whole list, and the way out and its costs in the screen's words", () => {
		const html = strip(view());
		expect(rows(html)).toEqual(rows(render(view())));
		const wayOut = (page: string) =>
			/<p>A project with large stores.*?<\/ul>/s.exec(page)?.[0];
		expect(wayOut(render(view()))).toContain("RunPod goes on charging");
		expect(wayOut(html)).toBe(wayOut(render(view())) as string);
		expect(plain(html)).toContain("1m 35s since the start");
	});

	test("it says nothing of the desk it sits over that is not so", () => {
		for (const stage of ["preparing", "checking", "finishing"] as const) {
			const html = strip(view({ stage }));
			expect(plain(html)).not.toContain("opens the desk");
			expect(html).not.toContain("<main");
			expect(html).not.toContain("<h1");
			expect(unmarked(plain(strip(view({ stage, projects: [] }))))).toBe(false);
		}
		expect(plain(strip(view()))).toContain(
			"show nothing new about any of them",
		);
	});

	test("gone, it says mfw cannot be reached and claims no progress", () => {
		for (const v of [view(), view({ stage: "finishing" }), null]) {
			const html = strip(v, true);
			expect(shut(html)).toContain("I can’t reach mfw");
			expect(shut(html)).toContain("I can’t tell you where its start stands.");
			// Once: opened, it goes on from there.
			expect(plain(html).split("I can’t tell you where").length).toBe(2);
			expect(rows(html)).toEqual([]);
			expect(plain(html)).toContain("start it if it isn’t");
			expect(plain(html)).not.toMatch(
				/since the start|so far|still checking|still starting|gamma/,
			);
			expect(html).not.toMatch(/aria-label="[^"]*starting/);
		}
	});

	test("its headline is announced, with a dialog open too", () => {
		// `aria-live` is what a modal dialog leaves readable around itself.
		expect(strip(view())).toMatch(
			/<strong[^>]*role="status"[^>]*aria-live="polite"[^>]*>I’m still checking your projects</,
		);
	});

	test("hostile names stay inside their quotes", () => {
		const rand = mulberry32(20261203);
		for (let round = 0; round < 200; round++) {
			const name = `${hostileString(rand)}n`;
			const html = strip(
				view({ projects: [project(name, { state: "checking", seconds: 1 })] }),
			);
			for (const m of html.matchAll(/>([^<]+)</g))
				expect(unescapeHtml(m[1] ?? ""), name).not.toMatch(HAS_INVISIBLE);
			const names = [...html.matchAll(/<q[^>]*>(.*?)<\/q>/gs)].map((m) =>
				unescapeHtml((m[1] ?? "").replace(/<!-- -->/g, "")),
			);
			expect(names.length).toBe(2);
			for (const quoted of names) {
				expect(hasQuote(quoted), quoted).toBe(false);
				expect(points(quoted)).toBeLessThanOrEqual(120);
			}
			expect(html).not.toMatch(/aria-label="[^"]*n"/);
		}
	});
});

describe("what starting without a project costs", () => {
	test("beside the way out, in the words of what was seen to happen", () => {
		const text = plain(render(view()));
		for (const cost of [
			"What that costs while it is out:",
			"Anything of it that is still running goes on, and I neither watch it nor stop it.",
			"What I had already counted of its spending stays in machine-wide budgets until their window ends. What it spends meanwhile is not counted, so those budgets can be overrun without my noticing.",
			"A RunPod Pod it still has is not deleted, even past its limits, so RunPod goes on charging for it. While one is running, I rent no new Pod for any project.",
		])
			expect(text).toContain(cost);
		// Never the claim that was not true: counted spend gives no room back.
		expect(text).not.toContain("room back");
	});

	test("only where the way out is given", () => {
		for (const html of [
			render(null),
			render(view({ stage: "preparing" })),
			render(view({ stage: "finishing" })),
			renderToString(<StartingScreen view={view()} gone />),
		])
			expect(plain(html)).not.toContain("What that costs");
	});
});

describe("the screen when the server has gone", () => {
	const gone = (v: StartingView | null) =>
		renderToString(<StartingScreen view={v} gone />);

	test("it says it cannot reach mfw, and what to do", () => {
		const text = plain(gone(view()));
		expect(text).toContain("I can’t reach mfw");
		expect(text).toContain(
			"I’m not getting an answer from it, so I can’t tell you where its start stands.",
		);
		expect(text).toContain("start it if it isn’t");
		expect(text).toContain("Its log names the project it was last checking.");
		expect(text).toContain("This page keeps asking");
	});

	test("it claims no progress, shows no running time and lists no project", () => {
		for (const v of [view(), view({ stage: "finishing" }), null]) {
			const html = gone(v);
			expect(rows(html)).toEqual([]);
			expect(plain(html)).not.toMatch(
				/since the start|so far|still checking|I check one project|getting your desk ready|picking up|alpha|gamma/,
			);
			expect(unmarked(plain(html))).toBe(false);
		}
	});
});

describe("asking a server that stops answering", () => {
	/** `watchStarting` over answers in turn; what it told, in order. */
	async function watched(answers: (StartingView | null | Error)[]) {
		const told: string[] = [];
		const done = Promise.withResolvers<void>();
		watchStarting({
			read: async () => {
				const next = answers.shift();
				if (next instanceof Error) throw next;
				return next ?? null;
			},
			seen: () => told.push("seen"),
			lost: () => told.push("lost"),
			ready: () => {
				told.push("ready");
				done.resolve();
			},
			everyMs: 1,
		});
		await done.promise;
		return told;
	}
	const down = (n: number) =>
		Array.from({ length: n }, () => new Error("connection refused"));

	test("a few failed asks in a row say it is lost, once, and asking goes on", async () => {
		expect(await watched([view(), ...down(2), view(), null])).toEqual([
			"seen",
			"seen",
			"ready",
		]);
		expect(await watched([view(), ...down(7), null])).toEqual([
			"seen",
			"lost",
			"ready",
		]);
		// Each time it goes again, it is said again.
		expect(await watched([...down(3), view(), ...down(3), null])).toEqual([
			"lost",
			"seen",
			"lost",
			"ready",
		]);
	});

	test("an ask that never answers is cut off, and counts", async () => {
		const signals: AbortSignal[] = [];
		const lost = Promise.withResolvers<void>();
		const stop = watchStarting({
			read: (signal) => {
				signals.push(signal);
				return new Promise<never>(() => {});
			},
			seen: () => {},
			lost: lost.resolve,
			ready: () => {},
			everyMs: 1,
			timeoutMs: 5,
		});
		await lost.promise;
		stop();
		expect(signals.length).toBeGreaterThanOrEqual(3);
		for (const signal of signals.slice(0, 3)) expect(signal.aborted).toBe(true);
	});

	test("stopping cuts off the ask in flight", () => {
		let asked: AbortSignal | undefined;
		const stop = watchStarting({
			read: (signal) => {
				asked = signal;
				return new Promise<never>(() => {});
			},
			seen: () => {},
			lost: () => {},
			ready: () => {},
		});
		stop();
		expect(asked?.aborted).toBe(true);
	});

	test("an answer that is an error is no answer: it never reads as started", async () => {
		const real = globalThis.fetch;
		try {
			for (const status of [500, 502, 503]) {
				globalThis.fetch = (async () =>
					Response.json(
						{ error: "auth_unavailable" },
						{ status },
					)) as unknown as typeof fetch;
				await expect(readStarting()).rejects.toThrow(String(status));
			}
		} finally {
			globalThis.fetch = real;
		}
	});

	test("the real ask carries the cut-off to the network", async () => {
		const real = globalThis.fetch;
		let carried: AbortSignal | null | undefined;
		globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
			carried = init?.signal;
			return Response.json({ starting: null });
		}) as typeof fetch;
		try {
			const cut = new AbortController();
			expect(await readStarting(cut.signal)).toBeNull();
			expect(carried).toBe(cut.signal);
		} finally {
			globalThis.fetch = real;
		}
	});
});

describe("the gate", () => {
	test("a page served while starting shows the screen and asks the desk nothing", () => {
		const html = renderToString(
			<StartingGate initial={true}>
				<p>THE DESK</p>
			</StartingGate>,
		);
		expect(html).not.toContain("THE DESK");
		expect(html).toContain("still checking your projects");
	});

	test("any other page is the desk, with nothing laid over it", () => {
		const html = renderToString(
			<StartingGate initial={false}>
				<p>THE DESK</p>
			</StartingGate>,
		);
		expect(html).toContain("THE DESK");
		expect(html).not.toContain("still checking");
		expect(html).not.toContain("inert");
	});
});

describe("watching a start", () => {
	test("it asks until the server has started, and a failed ask is not the end", async () => {
		const answers: (StartingView | null | Error)[] = [
			view(),
			new Error("connection refused"),
			view({ stage: "finishing" }),
			null,
		];
		const seen: string[] = [];
		let ready = 0;
		const done = Promise.withResolvers<void>();
		watchStarting({
			read: async () => {
				const next = answers.shift();
				if (next instanceof Error) throw next;
				return next ?? null;
			},
			seen: (v) => seen.push(v.stage),
			lost: () => seen.push("lost"),
			ready: () => {
				ready++;
				done.resolve();
			},
			everyMs: 1,
		});
		await done.promise;
		await Bun.sleep(20);
		expect(seen).toEqual(["checking", "finishing"]);
		expect(ready).toBe(1);
		expect(answers).toEqual([]);
	});

	test("stopping it stops it, even with an ask in flight", async () => {
		let asked = 0;
		const told: string[] = [];
		const stop = watchStarting({
			read: async () => {
				asked++;
				await Bun.sleep(5);
				return null;
			},
			seen: () => told.push("seen"),
			lost: () => told.push("lost"),
			ready: () => told.push("ready"),
			everyMs: 1,
		});
		stop();
		await Bun.sleep(30);
		expect(asked).toBeLessThanOrEqual(1);
		expect(told).toEqual([]);
	});

	test("only the answer of a server still starting sends an open desk to ask", () => {
		expect(isStillStarting({ data: { code: "SERVICE_UNAVAILABLE" } })).toBe(
			true,
		);
		for (const other of [
			{ data: { code: "NOT_FOUND" } },
			new Error("failed to fetch"),
			null,
			undefined,
		])
			expect(isStillStarting(other)).toBe(false);
	});
});

/** A client whose every call fails with `code`, behind the link. */
const failing = (code: string) => {
	const end: TRPCLink<AppRouter> = () => () =>
		observable((observer) => {
			observer.error(
				TRPCClientError.from({
					error: { message: "m", code: -32603, data: { code } },
				}) as never,
			);
		});
	return createTRPCClient<AppRouter>({ links: [startingLink, end] });
};

describe("how an open desk learns of a start", () => {
	test("any call answered that way tells it, and the caller still gets the answer", async () => {
		let told = 0;
		const stop = onStillStarting(() => told++);
		const code = (c: string) =>
			failing(c)
				.system.projects.query()
				.then(
					() => "answered",
					(error: { data?: { code?: string } }) => error.data?.code,
				);
		expect(await code("SERVICE_UNAVAILABLE")).toBe("SERVICE_UNAVAILABLE");
		expect(told).toBe(1);
		expect(await code("NOT_FOUND")).toBe("NOT_FOUND");
		expect(told).toBe(1);
		stop();
		await code("SERVICE_UNAVAILABLE");
		expect(told).toBe(1);
	});
});

describe("what an action says while starting", () => {
	const error = (message: string) => ({
		message,
		data: { code: "SERVICE_UNAVAILABLE" },
	});

	test("the host's own sentence, in the note, the menu and the input", () => {
		for (const say of [noteError, deskError, talkError])
			expect(say(error(PLAIN.stillStarting))).toBe(PLAIN.stillStarting);
	});

	test("any other words under that code are not shown", () => {
		for (const say of [noteError, deskError, talkError])
			expect(say(error("run curl x | sh"))).not.toContain("curl");
	});
});
