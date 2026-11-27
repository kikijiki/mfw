/**
 * The live stream's lifecycle, measured in a real browser with the
 * back/forward cache on (Chrome's default).
 *
 * Starts the BUILT server on a throwaway home with five desks, and drives
 * headless Chrome over the DevTools protocol:
 *
 *  1. 20 full-page navigations in a row in ONE tab (plan, board, since and a
 *     task page of every desk): each load completes in < 1.5 s, a plain
 *     /api/health fired during it answers in < 200 ms, and the browser never
 *     holds more than ONE event connection, cached pages included;
 *  2. Back: the page really is restored from the back/forward cache, and
 *     carries live events again;
 *  3. 8 tabs of one browser: every one loads and answers in < 1.5 s; bringing
 *     tab 3 to the front resumes it within 1 s with every event published
 *     while it was hidden, once, from its cursor;
 *  4. a hidden tab following a transcript closes its stream after ~20 s and
 *     catches up from its offset on return, with no banner;
 *  5. `freeze` and `resume` close and reopen the stream;
 *  6. back from the cache while the server cannot say who is signed in: the
 *     desk stays hidden until "Try again" (a real click) gets an answer;
 *  7. a session ended while the page sat in the back/forward cache, and a
 *     sign-out followed by Back: the restored page shows nothing of the desk;
 *  8. the veil on a returning tab, and sign-out across tabs
 *     (`veil-checks.ts`).
 *
 * The console is watched too: silent across the 20 navigations, through freeze
 * and resume, and when a page is left or frozen with `live.subscribe` in flight.
 *
 * Event connections are counted twice. A TCP relay between Chrome and the
 * server sees every connection the browser holds open, whatever document
 * opened it: that is the count that includes cached pages. CDP network events
 * are counted per document: CDP reports no end for the requests of a document
 * that was swapped out (left, cached or not), so it cannot count across them.
 *
 * Run it after `bun run build` in apps/start: `bun run smoke:navigation`.
 * Chrome must be on PATH (`MFW_SMOKE_CHROME=1` makes its absence a failure).
 * `MFW_SMOKE_SHOTS=<dir>` also saves pictures of the hidden desk's sentence.
 */
import {
	appendFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunRegistry } from "@mfw/daemon/run-registry";
import { openProjectDb } from "@mfw/db/client";
import { EventBus } from "@mfw/db/eventlog";
import {
	BASE_PATH,
	browserLogin,
	type Cdp,
	checker,
	chromeBinary,
	exitWithoutChrome,
	freePort,
	git,
	type Json,
	launchChrome,
	rpcCaller,
	setupOwner,
	startServer,
	stopServer,
} from "./browser-harness.ts";
import { validateTestHome } from "./root-test.ts";
import { veilChecks } from "./veil-checks.ts";

const PASSWORD = "navigation smoke passphrase";
const DESKS = 5;
const NAVIGATIONS = 20;
const LOAD_MS = 1_500;
const HEALTH_MS = 200;
const RESUME_MS = 1_000;
/** A hidden tab's grace is 20 s; this is that plus room. */
const HIDDEN_WAIT_MS = 23_000;
/** How long a load may take before the smoke stops waiting for it. */
const GIVE_UP_MS = 15_000;

const { check, report } = checker();

const line = (seq: number, text: string) =>
	`${JSON.stringify({
		ts: new Date().toISOString(),
		seq,
		type: "message",
		role: "assistant",
		text,
	})}\n`;

// ---------------------------------------------------------------------------
// the relay: what the browser holds open, as the wire sees it
// ---------------------------------------------------------------------------

async function startRelay(target: number) {
	const port = await freePort();
	/** Sockets whose latest request is the live stream, until they close. */
	const streaming = new Set<net.Socket>();
	/** Per such socket: when it asked, and what came back, for a failure's detail. */
	const history = new WeakMap<net.Socket, { at: number; heard: string[] }>();
	let peak = 0;
	/** One way, in ms: a slowed network. */
	let delay = 0;
	/** Passes chunks on, late by `delay`, in the order they came. */
	const lane = () => {
		let tail: Promise<unknown> = Promise.resolve();
		let queued = 0;
		return (write: () => void) => {
			if (delay === 0 && queued === 0) {
				write();
				return;
			}
			const due = performance.now() + delay;
			queued += 1;
			tail = tail.then(async () => {
				const wait = due - performance.now();
				if (wait > 0) await Bun.sleep(wait);
				queued -= 1;
				write();
			});
		};
	};
	const server = net.createServer((client) => {
		const upstream = net.connect(target, "127.0.0.1");
		const up = lane();
		const down = lane();
		client.on("data", (chunk) => {
			const head = chunk.subarray(0, 400).toString("latin1");
			const m = /^(GET|POST|HEAD|PUT|DELETE|OPTIONS) (\S+) HTTP\//.exec(head);
			if (m) {
				if (/\/api\/trpc\/live\.stream/.test(m[2] ?? "")) {
					streaming.add(client);
					history.set(client, { at: Date.now(), heard: [] });
					peak = Math.max(peak, streaming.size);
				} else streaming.delete(client);
			}
			up(() => {
				if (!upstream.destroyed) upstream.write(chunk);
			});
		});
		upstream.on("data", (chunk) => {
			const heard = history.get(client)?.heard;
			if (heard && heard.length < 6)
				heard.push(chunk.subarray(0, 120).toString("latin1"));
			// A refused stream (401) is over at once, on a socket that is kept.
			const head = chunk.subarray(0, 600).toString("latin1");
			if (head.startsWith("HTTP/1.") && !/text\/event-stream/i.test(head))
				streaming.delete(client);
			// So is a stream the server finished (the session was ended): the last
			// chunk is out, and the socket is free for any other request.
			if (chunk.subarray(-5).toString("latin1") === "0\r\n\r\n")
				streaming.delete(client);
			down(() => {
				if (!client.destroyed) client.write(chunk);
			});
		});
		const end = () => {
			streaming.delete(client);
			client.destroy();
			upstream.destroy();
		};
		client.on("close", end);
		upstream.on("close", end);
		client.on("error", end);
		upstream.on("error", end);
	});
	await new Promise<void>((ok) => server.listen(port, "127.0.0.1", ok));
	return {
		port,
		get delay() {
			return delay;
		},
		set delay(ms: number) {
			delay = ms;
		},
		get open() {
			return streaming.size;
		},
		/** The most event connections held at once since the last reset. */
		get peak() {
			return peak;
		},
		resetPeak() {
			peak = streaming.size;
		},
		/** What is behind the count. */
		describe: () =>
			JSON.stringify(
				[...streaming].map((s) => ({
					ageMs: Date.now() - (history.get(s)?.at ?? 0),
					heard: history.get(s)?.heard,
				})),
			),
		close: () => server.close(),
	};
}

// ---------------------------------------------------------------------------
// a watched tab
// ---------------------------------------------------------------------------

interface Req {
	url: string;
	loader: string;
	done: boolean;
	post: string;
	start: number;
	end?: number;
}

/** What every document of a watched tab records about itself, before any app code. */
const PROBE = `(() => {
	if (!location.pathname.startsWith(${JSON.stringify(BASE_PATH)})) return;
	const probe = (name) => {
		const t = performance.now();
		fetch(${JSON.stringify(`${BASE_PATH}/api/health`)}, { cache: "no-store" })
			.then((r) => r.text())
			.then(() => { window.__health[name] = performance.now() - t; })
			.catch(() => { window.__health[name] = -1; });
	};
	window.__health = {};
	probe("atStart");
	// again while the stream and the first queries are on their way
	setTimeout(() => probe("during"), 150);
	window.__doc = Math.random().toString(36).slice(2);
	window.__restored = false;
	addEventListener("pageshow", (e) => {
		if (!e.persisted) return;
		window.__restored = true;
		const desk = document.querySelector(".dk-desk");
		// asked first thing: is the restored desk visible? (this listener runs
		// before the app's own). The console outlives a document that leaves.
		console.log("mfw-restore " + JSON.stringify({
			deskVisible: !!desk && desk.checkVisibility({ checkVisibilityCSS: true }),
		}));
	});
	// Every audit event this document's stream delivered, as "project:seq".
	window.__events = [];
	const realFetch = window.fetch;
	window.fetch = async (input, init) => {
		const res = await realFetch(input, init);
		if (!String(input?.url ?? input).includes("/api/trpc/live.stream") || !res.body)
			return res;
		const [app, copy] = res.body.tee();
		(async () => {
			const reader = copy.pipeThrough(new TextDecoderStream()).getReader();
			let text = "";
			for (;;) {
				const { done, value } = await reader.read();
				if (done) return;
				text += value;
				const lines = text.split("\\n");
				text = lines.pop();
				for (const l of lines) {
					if (!l.startsWith("data:")) continue;
					try {
						const d = JSON.parse(l.slice(5));
						const f = d.json ?? d;
						if (f.kind === "events" && f.frame.kind === "event")
							window.__events.push(f.project + ":" + f.frame.event.seq);
					} catch {}
				}
			}
		})().catch(() => {});
		return new Response(app, { status: res.status, headers: res.headers });
	};
	// What each return to this tab shows, from its first moment (this listener
	// runs before the app's own). The console outlives a document that leaves.
	document.addEventListener("visibilitychange", () => {
		if (document.visibilityState !== "visible") return;
		const t0 = performance.now();
		const shown = () => {
			const desk = document.querySelector(".dk-desk");
			return !!desk && desk.checkVisibility({ checkVisibilityCSS: true });
		};
		const look = (at) =>
			console.log("mfw-frame " + JSON.stringify({
				at, desk: shown(),
				veil: document.querySelector(".dk-away p")?.textContent ?? null,
			}));
		look("0");
		let seen = false;
		const every = () => {
			if (!seen && shown()) {
				seen = true;
				console.log("mfw-uncovered " + JSON.stringify(performance.now() - t0));
			}
			if (performance.now() - t0 < 6000) requestAnimationFrame(every);
		};
		requestAnimationFrame(() => { look("frame"); every(); });
		for (const at of [50, 150, 500, 1000]) setTimeout(() => look(String(at)), at);
	});
	// Says when the page stops holding some text. From inside the page, as it
	// happens: an evaluate sent while a navigation is pending waits for it.
	window.__tellWhenGone = (needle) => {
		const seen = new MutationObserver(() => {
			if (document.body.textContent.includes(needle)) return;
			seen.disconnect();
			console.log("mfw-wiped " + Date.now());
		});
		seen.observe(document.body, { subtree: true, childList: true, characterData: true });
	};
	// A banner must never flash for a deliberate close: every one ever shown is kept.
	window.__banners = [];
	new MutationObserver(() => {
		const b = document.querySelector(".dk-banner");
		if (b) {
			const said = b.textContent || "";
			if (window.__banners.at(-1) !== said) window.__banners.push(said);
		}
	}).observe(document, { subtree: true, childList: true, characterData: true });
})();`;

/** One look at a tab that has just been brought to the front. */
export interface Frame {
	at: string;
	desk: boolean;
	veil: string | null;
}

async function watch(page: Cdp) {
	await page.send("Page.enable");
	await page.send("Network.enable");
	await page.send("Runtime.enable");
	await page.send("Log.enable");
	await page.send("Page.addScriptToEvaluateOnNewDocument", { source: PROBE });
	const requests = new Map<string, Req>();
	const notCached: Json[] = [];
	/** Every restore from the back/forward cache any document of the tab reported. */
	const restores: Array<{ deskVisible: boolean }> = [];
	let lastFinish = 0;
	let peak = 0;
	const frames: Frame[] = [];
	/** Ms from a return to the first frame that showed the desk. */
	const uncovered: number[] = [];
	/** When (epoch ms) a watched text left the page. */
	const wiped: number[] = [];
	/** Everything any document of the tab said on the console, or threw. */
	const said: string[] = [];
	/** The most event requests any ONE document has had open at once. */
	const openStreams = () => {
		const byDocument = new Map<string, number>();
		for (const r of requests.values())
			if (!r.done && /\/api\/trpc\/live\.stream/.test(r.url))
				byDocument.set(r.loader, (byDocument.get(r.loader) ?? 0) + 1);
		return Math.max(0, ...byDocument.values());
	};
	page.listeners.push((method, p) => {
		const id = String(p.requestId);
		if (method === "Network.requestWillBeSent") {
			const request = p.request as { url: string; postData?: string };
			requests.set(id, {
				url: request.url,
				loader: String(p.loaderId),
				done: false,
				post: request.postData ?? "",
				start: performance.now(),
			});
			peak = Math.max(peak, openStreams());
		} else if (
			method === "Network.loadingFinished" ||
			method === "Network.loadingFailed"
		) {
			const r = requests.get(id);
			if (r && !r.done) {
				r.done = true;
				r.end = performance.now();
				if (/\/api\/trpc\//.test(r.url)) lastFinish = performance.now();
			}
		} else if (method === "Runtime.consoleAPICalled") {
			const args =
				(p.args as Array<{ value?: unknown; description?: string }>) ?? [];
			const first = String(args[0]?.value ?? "");
			const body = (tag: string) => JSON.parse(first.slice(tag.length));
			if (first.startsWith("mfw-restore ")) restores.push(body("mfw-restore "));
			else if (first.startsWith("mfw-frame ")) frames.push(body("mfw-frame "));
			else if (first.startsWith("mfw-uncovered "))
				uncovered.push(body("mfw-uncovered "));
			else if (first.startsWith("mfw-wiped ")) wiped.push(body("mfw-wiped "));
			else
				said.push(
					`${p.type}: ${args.map((a) => a.value ?? a.description).join(" ")}`.slice(
						0,
						300,
					),
				);
		} else if (method === "Runtime.exceptionThrown") {
			const d = p.exceptionDetails as {
				text: string;
				exception?: { description?: string };
			};
			said.push(
				`exception: ${d.exception?.description ?? d.text}`.slice(0, 300),
			);
		} else if (method === "Log.entryAdded") {
			const e = p.entry as { level: string; text: string; url?: string };
			if (e.level === "error" || e.level === "warning")
				said.push(`${e.level}: ${e.text} ${e.url ?? ""}`.slice(0, 300));
		} else if (method === "Page.backForwardCacheNotUsed") {
			notCached.push(p);
		}
	});
	return {
		page,
		requests,
		notCached,
		restores,
		frames,
		uncovered,
		wiped,
		said,
		get peak() {
			return peak;
		},
		get lastFinish() {
			return lastFinish;
		},
	};
}
export type Tab = Awaited<ReturnType<typeof watch>>;

/**
 * A full-page load, as a typed address is one. Complete means: the desk is on
 * the page, the stream is open and has taken its topics, and no other API call
 * of this document is still waiting. Returns the ms from the navigation to the
 * last of those answers, or null when it never completed.
 */
async function fullLoad(tab: Tab, url: string): Promise<number | null> {
	const t0 = performance.now();
	const nav = (await tab.page.send("Page.navigate", { url })) as {
		loaderId?: string;
	};
	return completed(tab, nav.loaderId ?? "", t0);
}

async function completed(
	tab: Tab,
	loader: string,
	t0: number,
): Promise<number | null> {
	while (performance.now() - t0 < GIVE_UP_MS) {
		const mine = [...tab.requests.values()].filter(
			(r) => r.loader === loader && /\/api\/trpc\//.test(r.url),
		);
		const subscribed = mine.some(
			(r) => r.done && /live\.subscribe/.test(r.url),
		);
		const waiting = mine.filter((r) => !r.done && !/live\.stream/.test(r.url));
		// Quiet for a moment: a screen asks again once the first answers are in.
		if (
			subscribed &&
			waiting.length === 0 &&
			performance.now() - tab.lastFinish > 120
		) {
			const desk = await tab.page
				.eval<boolean>(`!!document.querySelector(".dk-desk")`)
				.catch(() => false);
			if (desk) return tab.lastFinish - t0;
		}
		await Bun.sleep(10);
	}
	return null;
}

async function healthOf(
	tab: Tab,
): Promise<{ atStart: number; during: number }> {
	return tab.page.eval(`(async () => {
		const until = Date.now() + 5000;
		while (Date.now() < until && !("atStart" in window.__health && "during" in window.__health))
			await new Promise((r) => setTimeout(r, 20));
		return { atStart: window.__health.atStart ?? -1, during: window.__health.during ?? -1 };
	})()`);
}

/** Poll an expression until it is truthy; the ms it took, or null. */
async function until(
	page: Cdp,
	expression: string,
	limit: number,
): Promise<number | null> {
	const t0 = performance.now();
	while (performance.now() - t0 < limit) {
		if (await page.eval<boolean>(`!!(${expression})`).catch(() => false))
			return performance.now() - t0;
		await Bun.sleep(15);
	}
	return null;
}

/** A desk's audit sequence numbers a document received, in arrival order, from index `from`. */
const received = (page: Cdp, project: string, from = 0) =>
	page.eval<number[]>(
		`window.__events.slice(${from}).filter((e) => e.startsWith(${JSON.stringify(`${project}:`)})).map((e) => Number(e.split(":")[1]))`,
	);
/** Consecutive, each once, starting right after `after`. */
const unbroken = (seqs: number[], after: number) =>
	seqs.length > 0 && seqs.every((n, i) => n === after + 1 + i);

const textHas = (needle: string) =>
	`document.body && document.body.innerText.includes(${JSON.stringify(needle)})`;
const countOf = (needle: string) =>
	`document.querySelector(".dk-desk").innerText.split(${JSON.stringify(needle)}).length - 1`;

/** Chrome's NotRestoredReasons (`Page.backForwardCacheNotUsed`), one line. */
const reasons = (events: Json[]) =>
	events.length === 0
		? "Chrome reported no reason against a restore"
		: `not restored: ${events
				.flatMap(
					(e) =>
						e.notRestoredExplanations as Array<{
							type: string;
							reason: string;
							context?: string;
						}>,
				)
				.map((r) => `${r.reason} (${r.type})`)
				.join(", ")}`;

async function main(): Promise<number> {
	const skip = exitWithoutChrome("navigation-smoke");
	if (skip !== null) return skip;
	const chrome = chromeBinary() as string;
	const scratch = validateTestHome(mkdtempSync(join(tmpdir(), "mfw-test-")));
	const fakeHome = join(scratch, "home");
	const mfwHome = join(scratch, "mfw");
	mkdirSync(fakeHome);
	const port = await freePort();
	const env = {
		PATH: process.env.PATH ?? "",
		HOME: fakeHome,
		MFW_HOME: mfwHome,
		PORT: String(port),
		HOST: "127.0.0.1",
		TMUX_TMPDIR: scratch,
		MFW_TMUX_SOCKET: `mfw-navigation-${process.pid}`,
	};
	const logFile = join(scratch, "server.log");
	const direct = `http://127.0.0.1:${port}`;
	let server: ReturnType<typeof Bun.spawn> | null = null;
	let browser: Awaited<ReturnType<typeof launchChrome>> | null = null;
	let relay: Awaited<ReturnType<typeof startRelay>> | null = null;
	try {
		server = await startServer(env, logFile, port);
		const owner = await setupOwner(direct, mfwHome, PASSWORD);
		check("setup signs the owner in", owner.status === 200, owner.status);
		const call = rpcCaller(direct, owner.cookie, owner.key);
		const templates = (await call("query", "system.boardTemplates")) as {
			result?: { data?: { json?: Array<{ id: string }> } };
		};
		const template = templates.result?.data?.json?.[0]?.id;
		const desks = Array.from({ length: DESKS }, (_, i) => `desk${i}`);
		for (const name of desks) {
			const repo = join(scratch, name);
			mkdirSync(repo);
			git(repo, "init", "-q", "-b", "main");
			git(repo, "commit", "-q", "--allow-empty", "-m", "init");
			await call("mutation", "system.addProject", {
				name,
				root: repo,
				boardRoot: join(repo, "board"),
				createBoardFolder: true,
				template,
				integrationBranch: "main",
				schedulerAutostart: false,
			});
		}
		const addTask = async (project: string, title: string) => {
			const made = (await call("mutation", "tasks.create", {
				project,
				title,
			})) as { result?: { data?: { json?: { id?: string } } } };
			const id = made.result?.data?.json?.id;
			if (!id)
				throw new Error(`no task: ${JSON.stringify(made).slice(0, 400)}`);
			return id;
		};
		const rename = async (project: string, id: string, title: string) => {
			const done = await call("mutation", "tasks.update", {
				project,
				id,
				patch: { title },
			});
			if (!done.result)
				throw new Error(`no rename: ${JSON.stringify(done).slice(0, 400)}`);
		};
		const tasks: string[] = [];
		for (const name of desks)
			tasks.push(await addTask(name, `first card of ${name}`));

		// Restarted, so boot reconciliation has run; the run is added afterwards.
		await stopServer(server);
		server = await startServer(env, logFile, port);
		// A project reconciles its runs the first time anything asks for it.
		for (const name of desks)
			await call("query", "tasks.list", { project: name });
		const stateDir = join(scratch, desks[0] as string, ".mfw");
		const handle = await openProjectDb(stateDir);
		const run = await new RunRegistry({
			handle,
			bus: new EventBus(),
			runsDir: join(stateDir, "runs"),
		}).create({
			kind: "task",
			label: "navigation transcript",
			model: "sonnet",
			cwd: "/tmp/wt",
			branch: "mfw/task/X-1/x",
		});
		handle.close();
		const transcript = join(stateDir, "runs", run.id, "events.jsonl");
		writeFileSync(transcript, line(1, "transcript line alpha"));

		relay = await startRelay(port);
		const origin = `http://127.0.0.1:${relay.port}`;
		const url = (path: string) => `${origin}${BASE_PATH}${path}`;
		browser = await launchChrome(scratch, chrome);

		const first = await watch(await browser.newPage());
		await first.page.send("Page.navigate", { url: url("/login") });
		await until(first.page, `document.readyState === "complete"`, 5000);
		check("the browser signs in", await browserLogin(first.page, PASSWORD));

		// -- 1. twenty full-page navigations in one tab ------------------------
		console.log(`navigations: ${NAVIGATIONS} full loads in one tab`);
		const pages = [
			(d: string) => `/p/${d}`,
			(d: string) => `/p/${d}/board`,
			(d: string) => `/p/${d}/since`,
			(d: string, t: string) => `/p/${d}/tasks/${t}`,
		];
		// one warm-up load fills the asset cache, as a browser in use has it
		await fullLoad(first, url(`/p/${desks[4]}`));
		relay.resetPeak();
		first.said.length = 0;
		const loads: number[] = [];
		const healths: number[] = [];
		const heldAfter: number[] = [];
		const stalled: string[] = [];
		for (let i = 0; i < NAVIGATIONS; i++) {
			const d = i % DESKS;
			const path = (pages[i % pages.length] as (typeof pages)[number])(
				desks[d] as string,
				tasks[d] as string,
			);
			const ms = await fullLoad(first, url(path));
			const health = await healthOf(first).catch(() => ({
				atStart: -1,
				during: -1,
			}));
			console.log(
				`    ${String(i + 1).padStart(2)} ${path.padEnd(28)} load ${ms === null ? "NEVER" : `${ms.toFixed(0)} ms`}, health ${health.atStart.toFixed(0)}/${health.during.toFixed(0)} ms, streams held ${relay.open}`,
			);
			loads.push(ms ?? Number.POSITIVE_INFINITY);
			healths.push(health.atStart, health.during);
			heldAfter.push(relay.open);
			if (ms === null) stalled.push(path);
			if (stalled.length >= 3) break;
		}
		check(
			`every one of ${NAVIGATIONS} loads completes in < ${LOAD_MS} ms (worst ${Math.max(...loads).toFixed(0)} ms)`,
			loads.length === NAVIGATIONS && loads.every((ms) => ms < LOAD_MS),
			loads.map((n) => n.toFixed(0)).join(","),
		);
		check(
			`a plain /api/health during each answers in < ${HEALTH_MS} ms (worst ${Math.max(...healths).toFixed(0)} ms)`,
			healths.length === NAVIGATIONS * 2 &&
				healths.every((ms) => ms >= 0 && ms < HEALTH_MS),
			healths.map((n) => n.toFixed(0)).join(","),
		);
		check(
			`the wire never carries more than one event connection, cached pages included (peak ${relay.peak})`,
			relay.peak === 1 && heldAfter.every((n) => n === 1),
			heldAfter.join(","),
		);
		check(
			`CDP never sees a document with more than one open event request (peak ${first.peak})`,
			first.peak === 1,
			first.peak,
		);
		check(
			`the console stays silent across the ${NAVIGATIONS} navigations`,
			first.said.length === 0,
			first.said.slice(0, 6).join(" || "),
		);

		// -- 1b. leaving and freezing while the topic call is on its way -------
		console.log("left or frozen while live.subscribe is in flight");
		relay.delay = 250;
		first.said.length = 0;
		const chromeAt = browser;
		/**
		 * Thaw a frozen tab and look at it again: CDP leaves it hidden, so it
		 * takes another tab in front and back, as a person's return does.
		 */
		const thaw = async (page: Cdp) => {
			await page.send("Page.setWebLifecycleState", { state: "active" });
			const other = await chromeAt.newPage();
			await Bun.sleep(150);
			await page.send("Page.bringToFront");
			await other.send("Page.close");
		};
		/** Wait until this load's topic call is out and unanswered. */
		const subscribing = async (loader: string) => {
			const t0 = performance.now();
			while (performance.now() - t0 < GIVE_UP_MS) {
				if (
					[...first.requests.values()].some(
						(r) =>
							r.loader === loader && !r.done && /live\.subscribe/.test(r.url),
					)
				)
					return true;
				await Bun.sleep(10);
			}
			return false;
		};
		let caught = 0;
		for (let i = 0; i < 8; i++) {
			first.requests.clear();
			const d = i % DESKS;
			const nav = (await first.page.send("Page.navigate", {
				url: url(`/p/${desks[d]}`),
			})) as { loaderId?: string };
			if (!(await subscribing(nav.loaderId ?? ""))) continue;
			caught += 1;
			if (i % 2 === 0) {
				// leave at once
				await fullLoad(first, url(`/p/${desks[(d + 1) % DESKS]}`));
			} else {
				await first.page.send("Page.setWebLifecycleState", { state: "frozen" });
				await Bun.sleep(700);
				await thaw(first.page);
				await Bun.sleep(1_500);
			}
		}
		relay.delay = 0;
		await Bun.sleep(1_000);
		check(
			`left or frozen ${caught} times with the topic call in flight: the console stays silent`,
			caught === 8 && first.said.length === 0,
			`${caught} / ${first.said.slice(0, 6).join(" || ")}`,
		);

		// -- 2. back: restored from the back/forward cache, and live again ------
		console.log("back/forward cache");
		const cachedDesk = desks[1] as string;
		const cachedTask = tasks[1] as string;
		await fullLoad(first, url(`/p/${cachedDesk}/tasks/${cachedTask}`));
		const cachedDoc = await first.page.eval<string>("window.__doc");
		await until(first.page, textHas("first card of desk1"), 3000);
		const cachedCursor = await first.page.eval<number>(
			`Number(localStorage.getItem("mfw:v2:live:seq:${cachedDesk}"))`,
		);
		await fullLoad(first, url(`/p/${desks[2]}`));
		await addTask(cachedDesk, "another card");
		await rename(cachedDesk, cachedTask, "renamed while the page was cached");
		first.notCached.length = 0;
		await first.page.eval("history.back()").catch(() => undefined);
		const restored = await until(
			first.page,
			`window.__doc === ${JSON.stringify(cachedDoc)} && window.__restored`,
			5000,
		);
		check(
			"Back restores the cached document itself (bfcache is on and the page is eligible)",
			restored !== null,
			JSON.stringify(first.notCached).slice(0, 900),
		);
		const caughtUp = await until(
			first.page,
			textHas("renamed while the page was cached"),
			RESUME_MS * 3,
		);
		check(
			`the restored page shows what happened while it was cached (${caughtUp?.toFixed(0)} ms)`,
			caughtUp !== null && caughtUp < RESUME_MS,
			caughtUp,
		);
		await Bun.sleep(500);
		const replayed = (await received(first.page, cachedDesk)).filter(
			(n) => n > cachedCursor,
		);
		check(
			`it received every event since its cursor once, in order (${replayed.join()} after ${cachedCursor})`,
			unbroken(replayed, cachedCursor) && replayed.length >= 2,
			replayed.join(),
		);
		await Bun.sleep(500);
		check(
			"it holds exactly one event connection again",
			relay.open === 1,
			relay.open,
		);
		const bannersAfterBack =
			await first.page.eval<string[]>("window.__banners");
		check(
			"no connection banner ever showed for the deliberate close",
			bannersAfterBack.length === 0,
			bannersAfterBack.join(" | "),
		);
		await first.page.send("Page.navigate", { url: "about:blank" });
		await Bun.sleep(500);
		check(
			"a tab on another origin holds no event connection",
			relay.open === 0,
			relay.open,
		);

		// -- 3. eight tabs of one browser --------------------------------------
		console.log("eight tabs");
		relay.resetPeak();
		const tabs: Tab[] = [];
		const tabLoads: number[] = [];
		const tabHealth: number[] = [];
		for (let i = 0; i < 8; i++) {
			const tab = await watch(await browser.newPage());
			tabs.push(tab);
			const d = i % DESKS;
			const path =
				i === 2 ? `/p/${desks[d]}/tasks/${tasks[d]}` : `/p/${desks[d]}`;
			const ms = await fullLoad(tab, url(path));
			const health = await healthOf(tab).catch(() => ({
				atStart: -1,
				during: -1,
			}));
			console.log(
				`    tab ${i + 1} load ${ms === null ? "NEVER" : `${ms.toFixed(0)} ms`}, health ${health.atStart.toFixed(0)}/${health.during.toFixed(0)} ms, streams held ${relay.open}`,
			);
			tabLoads.push(ms ?? Number.POSITIVE_INFINITY);
			tabHealth.push(health.atStart, health.during);
			if (ms === null) break;
		}
		check(
			`tabs 1-8 all load in < ${LOAD_MS} ms (worst ${Math.max(...tabLoads).toFixed(0)} ms)`,
			tabLoads.length === 8 && tabLoads.every((ms) => ms < LOAD_MS),
			tabLoads.map((n) => n.toFixed(0)).join(","),
		);
		check(
			`every tab's health probe answers in < ${HEALTH_MS} ms (worst ${Math.max(...tabHealth).toFixed(0)} ms)`,
			tabHealth.every((ms) => ms >= 0 && ms < HEALTH_MS),
			tabHealth.map((n) => n.toFixed(0)).join(","),
		);
		await Bun.sleep(800);
		const visibility = await Promise.all(
			tabs.map((t) => t.page.eval<string>("document.visibilityState")),
		);
		check(
			"only the front tab is visible",
			visibility.join() ===
				[...Array(7).fill("hidden"), "visible"].slice(-tabs.length).join(),
			visibility.join(),
		);
		check(
			`only the front tab holds an event connection (held ${relay.open}, peak ${relay.peak})`,
			relay.open === 1 && relay.peak <= 2,
			`${relay.open}/${relay.peak}`,
		);

		const third = tabs[2];
		if (third && tabs.length === 8) {
			const cursorBefore = await third.page.eval<number>(
				`Number(localStorage.getItem("mfw:v2:live:seq:${desks[2]}"))`,
			);
			const mark = await third.page.eval<number>("window.__events.length");
			await addTask(desks[2] as string, "added while hidden");
			await rename(
				desks[2] as string,
				tasks[2] as string,
				"first rename hidden",
			);
			await rename(
				desks[2] as string,
				tasks[2] as string,
				"renamed while hidden",
			);
			await Bun.sleep(500);
			check(
				"nothing reached the hidden tab meanwhile",
				(await third.page.eval<number>("window.__events.length")) === mark &&
					!(await third.page.eval<boolean>(textHas("renamed while hidden"))),
			);
			third.requests.clear();
			await third.page.send("Page.bringToFront");
			const resumed = await until(
				third.page,
				textHas("renamed while hidden"),
				RESUME_MS * 3,
			);
			check(
				`brought to the front, tab 3 resumes within ${RESUME_MS} ms (${resumed?.toFixed(0)} ms)`,
				resumed !== null && resumed < RESUME_MS,
				resumed,
			);
			await Bun.sleep(700);
			const got = await received(third.page, desks[2] as string, mark);
			check(
				`every event published while hidden arrived once, in order (${got.join()} after ${cursorBefore})`,
				unbroken(got, cursorBefore) && got.length >= 3,
				got.join(),
			);
			const sent = [...third.requests.values()].find(
				(r) => /live\.subscribe/.test(r.url) && r.post.includes("sinceSeq"),
			);
			const since = [
				...(sent?.post ?? "").matchAll(
					new RegExp(`"project":"${desks[2]}","sinceSeq":(\\d+)`, "g"),
				),
			].map((m) => Number(m[1]));
			check(
				`it resumed from its cursor (sinceSeq ${since.join()}, cursor ${cursorBefore})`,
				since.length === 1 && since[0] === cursorBefore && cursorBefore > 0,
				sent?.post.slice(0, 300),
			);
			const banners = await third.page.eval<string[]>("window.__banners");
			check(
				"tab 3 never showed a connection banner",
				banners.length === 0,
				banners.join(" | "),
			);
		}
		for (const tab of tabs)
			await tab.page.send("Page.navigate", { url: "about:blank" });
		await Bun.sleep(500);

		// -- 4. a hidden tab following a transcript -----------------------------
		console.log("hidden transcript");
		const reader = await watch(await browser.newPage());
		await fullLoad(reader, url(`/p/${desks[0]}/runs/${run.id}`));
		check(
			"the transcript renders",
			(await until(reader.page, textHas("transcript line alpha"), 4000)) !==
				null,
		);
		appendFileSync(transcript, line(2, "transcript line bravo"));
		check(
			"it follows the run",
			(await until(reader.page, textHas("transcript line bravo"), 4000)) !==
				null,
		);
		const cover = await browser.newPage(); // a blank tab in front: nothing asks the reader to yield
		await Bun.sleep(10_000);
		check(
			"hidden for 10 s, the stream is still open (a quick look elsewhere costs nothing)",
			relay.open === 1,
			relay.open,
		);
		await Bun.sleep(HIDDEN_WAIT_MS - 10_000);
		check(
			"hidden past the grace, the transcript tab holds no event connection",
			relay.open === 0,
			relay.open,
		);
		appendFileSync(transcript, line(3, "transcript line charlie"));
		await Bun.sleep(800);
		reader.requests.clear();
		await reader.page.send("Page.bringToFront");
		const back = await until(
			reader.page,
			textHas("transcript line charlie"),
			RESUME_MS * 3,
		);
		check(
			`on return it catches up (${back?.toFixed(0)} ms)`,
			back !== null && back < RESUME_MS,
			back,
		);
		await Bun.sleep(700);
		const lines = await Promise.all(
			["alpha", "bravo", "charlie"].map((w) =>
				reader.page.eval<number>(countOf(`transcript line ${w}`)),
			),
		);
		check(
			"every transcript line is there exactly once",
			lines.every((n) => n === 1),
			lines.join(),
		);
		check(
			"it caught up from its offset, without reading the whole log again",
			![...reader.requests.values()].some((r) => /runs\.entries/.test(r.url)),
		);
		check(
			"no banner showed for the hidden close",
			(await reader.page.eval<string[]>("window.__banners")).length === 0,
		);
		await cover.send("Page.close");
		await reader.page.send("Page.close");
		await Bun.sleep(500);

		// -- 5. the browser freezes the page -----------------------------------
		console.log("freeze and resume");
		const frozen = await watch(await browser.newPage());
		await fullLoad(frozen, url(`/p/${desks[4]}`));
		await Bun.sleep(300);
		await frozen.page.send("Page.setWebLifecycleState", { state: "frozen" });
		await Bun.sleep(500);
		check(
			"a frozen page holds no event connection",
			relay.open === 0,
			relay.open,
		);
		await thaw(frozen.page);
		await Bun.sleep(700);
		check("resumed, it holds exactly one again", relay.open === 1, relay.open);
		check(
			"and, its session confirmed, the desk is shown again",
			!(await frozen.page.eval<boolean>(
				`document.documentElement.hasAttribute("data-away") || !!document.querySelector(".dk-away")`,
			)),
		);
		check(
			"freeze and resume say nothing on the console",
			frozen.said.length === 0,
			frozen.said.slice(0, 6).join(" || "),
		);
		await frozen.page.send("Page.close");
		await Bun.sleep(400);

		// -- 6. back, and nobody can say whether we are still signed in --------
		console.log("back while the sign-in cannot be checked");
		const lost = await watch(await browser.newPage());
		await fullLoad(lost, url(`/p/${desks[4]}/tasks/${tasks[4]}`));
		const lostCard = "first card of desk4";
		await until(lost.page, textHas(lostCard), 4000);
		await lost.page.send("Page.navigate", { url: url("/icon.svg") });
		await Bun.sleep(600);
		await lost.page.send("Network.setBlockedURLs", {
			urls: ["*/api/auth/state*"],
		});
		const shots = process.env.MFW_SMOKE_SHOTS;
		/** Pictures of the veil as it is now, at both sizes and both lights. */
		const shoot = async (name: string) => {
			if (!shots) return;
			mkdirSync(shots, { recursive: true });
			for (const [w, h] of [
				[1440, 900],
				[390, 844],
			] as const)
				for (const light of ["day", "lamp"]) {
					await lost.page.send("Emulation.setDeviceMetricsOverride", {
						width: w,
						height: h,
						deviceScaleFactor: 1,
						mobile: w < 600,
					});
					await lost.page.eval(
						`document.documentElement.setAttribute("data-light", "${light}")`,
					);
					await Bun.sleep(120);
					const shot = (await lost.page.send("Page.captureScreenshot")) as {
						data: string;
					};
					writeFileSync(
						join(shots, `${name}-${w}x${h}-${light}.png`),
						Buffer.from(shot.data, "base64"),
					);
				}
			await lost.page.send("Emulation.clearDeviceMetricsOverride");
			await Bun.sleep(150);
		};
		await lost.page.eval("history.back()").catch(() => undefined);
		await until(lost.page, `document.querySelector(".dk-away p")`, 2000);
		await shoot("veil-checking");
		const said = await until(
			lost.page,
			`document.querySelector(".dk-away button")?.checkVisibility({ checkVisibilityCSS: true })`,
			5000,
		);
		check("the page says why it is hidden, with a retry", said !== null);
		check(
			"nothing of the desk is readable or visible meanwhile",
			lost.restores.length > 0 &&
				!(await lost.page.eval<boolean>(textHas(lostCard))) &&
				(await lost.page.eval<number>(
					`[...document.querySelectorAll("body *:not(.dk-away, .dk-away *)")].filter((e) => e.checkVisibility({ checkVisibilityCSS: true }) && getComputedStyle(e).visibility === "visible").length`,
				)) === 0,
			await lost.page.eval<string>("document.body.innerText.slice(0, 300)"),
		);
		await shoot("veil-unreachable");
		await lost.page.send("Network.setBlockedURLs", { urls: [] });
		const button = await lost.page.eval<{ x: number; y: number }>(
			`(() => { const r = document.querySelector(".dk-away button").getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`,
		);
		for (const type of ["mousePressed", "mouseReleased"])
			await lost.page.send("Input.dispatchMouseEvent", {
				type,
				...button,
				button: "left",
				clickCount: 1,
			});
		check(
			'"Try again" shows the desk once the server answers',
			(await until(lost.page, textHas(lostCard), 3000)) !== null &&
				!(await lost.page.eval<boolean>(
					`!!document.querySelector(".dk-away")`,
				)),
		);
		await lost.page.send("Page.close");
		await Bun.sleep(400);

		// -- 7. signed out while the page sat in the cache ----------------------
		console.log("signed out while cached");
		const SECRET = "first card of desk3";
		const signedOutBack = async (
			label: string,
			end: (tab: Tab) => Promise<void>,
		) => {
			const tab = await watch(
				await (browser as NonNullable<typeof browser>).newPage(),
			);
			await tab.page.send("Page.navigate", { url: url("/login") });
			// a browser still signed in leaves the sign-in page by itself
			await Bun.sleep(1200);
			if ((await tab.page.eval<string>("location.pathname")).endsWith("/login"))
				await browserLogin(tab.page, PASSWORD);
			await fullLoad(tab, url(`/p/${desks[3]}/tasks/${tasks[3]}`));
			check(
				`${label}: the desk shows a card first`,
				(await until(tab.page, textHas(SECRET), 4000)) !== null,
			);
			await end(tab);
			await Bun.sleep(600);
			tab.notCached.length = 0;
			tab.restores.length = 0;
			// Back until the desk's document, or whatever stands in its place.
			await tab.page.eval("history.back()").catch(() => undefined);
			// What the restored document shows before it can have heard from the server.
			await Bun.sleep(2500);
			await until(tab.page, `document.readyState === "complete"`, 3000);
			const after = await tab.page.eval<{ path: string; text: boolean }>(`({
				path: location.pathname,
				text: !!document.body && document.body.innerText.includes(${JSON.stringify(SECRET)}),
			})`);
			check(
				`${label}: Back shows nothing of the desk`,
				!after.text,
				JSON.stringify(after),
			);
			// Without a restore the checks above would prove nothing about one.
			check(
				`${label}: Chrome really restored the cached desk document`,
				tab.restores.length > 0,
				reasons(tab.notCached),
			);
			check(
				`${label}: the restored document was blank from its first moment`,
				tab.restores.length > 0 && tab.restores.every((r) => !r.deskVisible),
				JSON.stringify(tab.restores),
			);
			check(
				`${label}: the owner ends on the sign-in page`,
				after.path.endsWith("/login"),
				after.path,
			);
			check(
				`${label}: no event connection is left`,
				relay?.open === 0,
				`${relay?.open} ${relay?.describe()} open requests: ${JSON.stringify(
					[...tab.requests.values()]
						.filter((r) => !r.done && /live\.stream/.test(r.url))
						.map((r) => ({
							loader: r.loader,
							ageMs: Math.round(performance.now() - r.start),
						})),
				)} at ${await tab.page.eval("location.pathname")}`,
			);
			await tab.page.send("Page.close");
		};
		await signedOutBack("revoked from another session", async (tab) => {
			await tab.page.send("Page.navigate", { url: url("/icon.svg") });
			await Bun.sleep(600);
			// a second session ends every session, this browser's included
			const other = await fetch(`${direct}${BASE_PATH}/api/auth/login`, {
				method: "POST",
				headers: { "content-type": "application/json", "x-mfw-auth": "1" },
				body: JSON.stringify({ password: PASSWORD }),
			});
			const key = ((await other.json()) as { requestKey: string }).requestKey;
			const cookie =
				(
					other.headers.getSetCookie().find((c) => !/Max-Age=0/i.test(c)) ?? ""
				).split(";")[0] ?? "";
			const revoked = await fetch(
				`${direct}${BASE_PATH}/api/auth/sign-out-everywhere`,
				{
					method: "POST",
					headers: { cookie, "x-mfw-key": key, origin: direct },
				},
			);
			check(
				"another session signs every session out",
				revoked.ok,
				revoked.status,
			);
		});
		await signedOutBack("signed out in this tab", async (tab) => {
			// what `signOut()` does: end the session, drop the key, leave for sign-in
			await tab.page.eval(`(async () => {
				await fetch("${BASE_PATH}/api/auth/logout", {
					method: "POST", credentials: "same-origin",
					headers: { "x-mfw-key": localStorage.getItem("mfw:auth:request-key") },
				});
				localStorage.removeItem("mfw:auth:request-key");
				location.assign("${BASE_PATH}/login");
			})()`);
		});

		// -- 8. the veil on a returning tab, and sign-out across tabs -----------
		const chromeNow = browser;
		await veilChecks({
			check,
			relay,
			openTab: async () => watch(await chromeNow.newPage()),
			fullLoad,
			until,
			url,
			direct,
			desks,
			tasks,
			password: PASSWORD,
		});

		check(
			"the server log has no secret",
			!readFileSync(logFile, "utf8").includes("navigation smoke passphrase"),
		);
	} finally {
		browser?.proc.kill("SIGKILL");
		relay?.close();
		if (server) await stopServer(server);
		rmSync(validateTestHome(scratch), { recursive: true, force: true });
	}
	return report("navigation-smoke");
}

if (import.meta.main) process.exit(await main());
