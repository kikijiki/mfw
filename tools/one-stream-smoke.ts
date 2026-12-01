/**
 * One stream per tab, measured in a real browser.
 *
 * Starts the BUILT server on a throwaway home with seven real projects (git
 * repos) and two live task runs with transcripts, signs in, and drives headless
 * Chrome over the DevTools protocol. Asserts, through CDP network events, that
 * a tab holding all seven desks, the usage meters and a transcript has exactly
 * ONE open event-stream connection, and that an ordinary request completes in
 * under 200 ms meanwhile. A control opens six streams from one page (the old
 * shape: a stream per desk) and shows the request starving on this same server.
 *
 * Run it after `bun run build` in apps/start: `bun run smoke:one-stream`.
 * Chrome must be on PATH (`MFW_SMOKE_CHROME=1` makes its absence a failure).
 */
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunRegistry } from "@mfw/daemon/run-registry";
import { openProjectDb } from "@mfw/db/client";
import { EventBus } from "@mfw/db/eventlog";
import {
	BASE_PATH,
	browserLogin,
	checker,
	chromeBinary,
	exitWithoutChrome,
	freePort,
	git,
	launchChrome,
	rpcCaller,
	setupOwner,
	startServer,
	stopServer,
} from "./browser-harness.ts";
import { validateTestHome } from "./root-test.ts";

const PASSWORD = "one stream smoke passphrase";
const DESKS = 7;
const line = (seq: number, text: string) => ({
	ts: new Date().toISOString(),
	seq,
	type: "message",
	role: "assistant",
	text,
});
/** The bound the task sets for an ordinary request with everything open. */
const FAST_MS = 200;

const { check, report } = checker();

async function main(): Promise<number> {
	const skip = exitWithoutChrome("one-stream-smoke");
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
		MFW_TMUX_SOCKET: `mfw-one-stream-${process.pid}`,
	};
	const logFile = join(scratch, "server.log");
	const origin = `http://127.0.0.1:${port}`;
	let server: ReturnType<typeof Bun.spawn> | null = null;
	let browser: Awaited<ReturnType<typeof launchChrome>> | null = null;
	try {
		server = await startServer(env, logFile, port);
		const owner = await setupOwner(origin, mfwHome, PASSWORD);
		check(
			"setup signs the owner in",
			owner.status === 200 && !!owner.key,
			owner.status,
		);
		const call = rpcCaller(origin, owner.cookie, owner.key);

		const templates = (await call("query", "system.boardTemplates")) as {
			result?: { data?: { json?: Array<{ id: string }> } };
		};
		const template = templates.result?.data?.json?.[0]?.id;
		const names: string[] = [];
		for (let i = 0; i < DESKS; i++) {
			const name = `desk${i}`;
			const repo = join(scratch, name);
			mkdirSync(repo);
			git(repo, "init", "-q", "-b", "main");
			git(repo, "commit", "-q", "--allow-empty", "-m", "init");
			const added = await call("mutation", "system.addProject", {
				name,
				root: repo,
				boardRoot: join(repo, "board"),
				createBoardFolder: true,
				template,
				integrationBranch: "main",
				schedulerAutostart: false,
			});
			if (!added.result)
				console.log("addProject:", JSON.stringify(added).slice(0, 300));
			names.push(name);
		}
		const listed = (await call("query", "system.projects")) as {
			result?: { data?: { json?: unknown[] } };
		};
		check(
			`${DESKS} projects are attached`,
			(listed.result?.data?.json?.length ?? 0) >= DESKS,
			JSON.stringify(listed).slice(0, 200),
		);

		// Restarted, so boot reconciliation (which ends runs the supervisor does
		// not own) is over before the runs below are added. A live server is not a
		// started one: `/api/health` answers while desks are still being opened. A
		// signed-in query answers only after that, and lists the desks that did.
		await stopServer(server);
		server = await startServer(env, logFile, port);
		const reopened = (await call("query", "system.projects")) as {
			result?: { data?: { json?: Array<{ name: string }> } };
		};
		const back = reopened.result?.data?.json?.map((p) => p.name);
		const missing = names.filter((n) => !back?.includes(n));
		check(
			`all ${DESKS} desks opened again after the restart`,
			missing.length === 0,
			back
				? `missing: ${missing.join(" ")}`
				: JSON.stringify(reopened).slice(0, 300),
		);

		// Two live transcripts: runs in a non-terminal state with a few lines.
		// Written straight into the project's database, which SQLite shares.
		const runIds: string[] = [];
		for (const n of [names[0], names[0]]) {
			const dir = join(scratch, n as string, ".mfw");
			const handle = await openProjectDb(dir);
			const registry = new RunRegistry({
				handle,
				bus: new EventBus(),
				runsDir: join(dir, "runs"),
			});
			const row = await registry.create({
				kind: "task",
				label: "one-stream transcript",
				model: "sonnet",
				cwd: "/tmp/wt",
				branch: "mfw/task/X-1/x",
			});
			writeFileSync(
				join(dir, "runs", row.id, "events.jsonl"),
				`${JSON.stringify(line(1, "hello from the run"))}\n`,
			);
			runIds.push(row.id);
			handle.close();
		}

		browser = await launchChrome(scratch, chrome);
		const page = await browser.newPage();
		await page.send("Page.enable");
		await page.send("Network.enable");

		// -- the network, as the browser sees it ------------------------------
		const requests = new Map<
			string,
			{ url: string; done: boolean; at: number }
		>();
		page.listeners.push((method, p) => {
			const id = String(p.requestId);
			if (method === "Network.requestWillBeSent")
				requests.set(id, {
					url: String((p.request as { url: string }).url),
					done: false,
					at: Date.now(),
				});
			if (
				method === "Network.loadingFinished" ||
				method === "Network.loadingFailed"
			) {
				const r = requests.get(id);
				if (r) r.done = true;
			}
		});
		const STREAM =
			/\/api\/trpc\/(live\.stream|live\.events|live\.runOutput|usage\.changes)/;
		const openStreams = () =>
			[...requests.values()].filter((r) => STREAM.test(r.url) && !r.done);
		const everStreams = () =>
			[...requests.values()].filter((r) => STREAM.test(r.url));
		/** A full page load: whatever the old document held open is gone with it. */
		const load = async (path: string) => {
			for (const r of requests.values()) r.done = true;
			requests.clear();
			await page.send("Page.navigate", { url: `${origin}${BASE_PATH}${path}` });
			await Bun.sleep(2000);
		};
		/** In-app navigation: the same document, the same stream. */
		const visit = async (path: string) => {
			await page.eval(
				`(() => { history.pushState({}, "", ${JSON.stringify(`${BASE_PATH}${path}`)}); dispatchEvent(new PopStateEvent("popstate")); })()`,
			);
			await Bun.sleep(700);
		};
		const timeQuery = () =>
			page.eval<number>(`(async () => {
				const key = localStorage.getItem("mfw:auth:request-key") || "";
				const t = performance.now();
				const input = encodeURIComponent(JSON.stringify({ json: null }));
				const r = await fetch("${BASE_PATH}/api/trpc/system.projects?input=" + input, {
					headers: { "x-mfw-key": key },
					signal: AbortSignal.timeout(8000),
				}).catch(() => null);
				if (r) await r.text();
				return r && r.ok ? performance.now() - t : -1;
			})()`);

		// Sign in as the browser would, then use the app.
		await load("/login");
		const signedIn = await browserLogin(page, PASSWORD);
		check("the browser signs in", signedIn);

		// -- 7 desks, the usage feed and a transcript, in ONE tab -------------
		// One page load; every later move is in-app, so the document (and what
		// it holds open) is the same throughout.
		await load(`/p/${names[0]}`);
		for (const n of names) await visit(`/p/${n}`);
		await visit(`/p/${names[0]}/runs/${runIds[0]}`);
		await Bun.sleep(1500);
		const open = openStreams();
		check(
			`one open event stream with ${DESKS} desks and a transcript (saw ${open.length})`,
			open.length === 1,
			open.map((r) => r.url).join(" "),
		);
		check(
			"one stream was ever opened by this tab, and no per-project, usage or transcript stream",
			everStreams().length === 1 &&
				/live\.stream/.test(everStreams()[0]?.url ?? ""),
			everStreams()
				.map((r) => r.url)
				.join(" "),
		);
		const shown = () =>
			page.eval<boolean>(
				`document.body.innerText.includes("hello from the run")`,
			);
		check("the transcript snapshot renders", await shown());
		check(
			"still exactly one open stream afterwards",
			openStreams().length === 1,
			openStreams().length,
		);

		const samples: number[] = [];
		for (let i = 0; i < 12; i++) samples.push(await timeQuery());
		samples.sort((a, b) => a - b);
		const median = samples[Math.floor(samples.length / 2)] as number;
		const worst = samples.at(-1) as number;
		console.log(
			`  measured: median ${median.toFixed(1)} ms, worst ${worst.toFixed(1)} ms over ${samples.length} requests with ${openStreams().length} stream(s) open`,
		);
		check(
			`a request completes in < ${FAST_MS} ms`,
			worst >= 0 && worst < FAST_MS,
			samples.join(","),
		);

		// Switching desks is in-app too: it adds no connection.
		for (const n of names) await visit(`/p/${n}`);
		check(
			"switching through every desk again opens no stream",
			everStreams().length === 1 && openStreams().length === 1,
			everStreams().length,
		);

		// -- the protocol end to end: 7 desks, usage and 2 transcripts on ONE stream
		// A page speaking `live.stream` / `live.subscribe` by hand over the real
		// HTTP stack: the topics a busy tab holds, all on a single connection.
		const browserKey = await page.eval<string>(
			`localStorage.getItem("mfw:auth:request-key") || ""`,
		);
		const rawPage = await browser.newPage();
		await rawPage.send("Page.enable");
		await rawPage.send("Page.navigate", { url: `${origin}${BASE_PATH}/login` });
		await Bun.sleep(1200);
		const wire = await rawPage.eval<{
			status: number;
			subscribe: number;
			text: string;
			ms: number;
		}>(`(async () => {
			const key = ${JSON.stringify(browserKey)};
			const ac = new AbortController();
			const res = await fetch("${BASE_PATH}/api/trpc/live.stream", {
				headers: { "x-mfw-key": key, accept: "text/event-stream" },
				signal: ac.signal,
			});
			const reader = res.body.getReader();
			const dec = new TextDecoder();
			let text = "";
			const pump = (async () => {
				for (;;) {
					const r = await reader.read().catch(() => ({ done: true }));
					if (r.done) return;
					text += dec.decode(r.value);
				}
			})();
			for (let i = 0; i < 100 && !/"streamId":"/.test(text); i++)
				await new Promise((r) => setTimeout(r, 20));
			const streamId = /"streamId":"([^"]+)"/.exec(text)?.[1];
			const names = ${JSON.stringify(names)};
			const runs = ${JSON.stringify(runIds)};
			const topics = [
				{ kind: "usage", key: "usage" },
				...names.map((n) => ({ kind: "events", key: "events:" + n, project: n, sinceSeq: 0 })),
				...runs.map((id, i) => ({
					kind: "runOutput", key: "out" + i, project: names[0], runId: id,
					file: "events.jsonl", offset: 0,
				})),
			];
			const sub = await fetch("${BASE_PATH}/api/trpc/live.subscribe", {
				method: "POST",
				headers: { "x-mfw-key": key, "content-type": "application/json" },
				body: JSON.stringify({ json: { streamId, topics } }),
			});
			await new Promise((r) => setTimeout(r, 2500));
			const t = performance.now();
			const input = encodeURIComponent(JSON.stringify({ json: null }));
			const q = await fetch("${BASE_PATH}/api/trpc/system.projects?input=" + input, {
				headers: { "x-mfw-key": key },
			});
			await q.text();
			const ms = performance.now() - t;
			ac.abort();
			return { status: res.status, subscribe: sub.status, text, ms };
		})()`);
		check(
			"the raw stream opens and takes the topic set",
			wire.status === 200 && wire.subscribe === 200,
			`${wire.status}/${wire.subscribe}`,
		);
		check(
			"the usage topic delivers on it",
			/"kind":"usage"/.test(wire.text) && /"topic":"usage"/.test(wire.text),
		);
		for (const i of [0, 1])
			check(
				`transcript ${i} (a runOutput topic) delivers its bytes, tagged`,
				new RegExp(`"topic":"out${i}"`).test(wire.text),
			);
		check(
			"the transcript text came through",
			wire.text.includes("hello from the run"),
		);
		check(
			`a request beside 7 desks and 2 transcripts takes < ${FAST_MS} ms (${wire.ms.toFixed(1)} ms)`,
			wire.ms < FAST_MS,
		);
		await rawPage.eval("0");

		// -- control: the old shape, a stream per desk, starves requests -------
		const control = await browser.newPage();
		await control.send("Page.enable");
		await control.send("Page.navigate", { url: `${origin}${BASE_PATH}/login` });
		await Bun.sleep(1200);
		const starved = await control.eval<{
			streams: number;
			ms: number;
			st: unknown;
		}>(`(async () => {
			const key = ${JSON.stringify(browserKey)};
			const aborts = [];
			// Six event streams from one page: the connection limit per origin.
			for (let i = 0; i < 6; i++) {
				const ac = new AbortController();
				aborts.push(ac);
				fetch("${BASE_PATH}/api/trpc/live.stream", {
					headers: { "x-mfw-key": key, accept: "text/event-stream" },
					signal: ac.signal,
				}).then(r => { window.__st = (window.__st || []).concat(r.status); return r.body && r.body.getReader().read(); }).catch((e) => { window.__st = (window.__st || []).concat(String(e)); });
			}
			await new Promise(r => setTimeout(r, 500));
			const t = performance.now();
			const input = encodeURIComponent(JSON.stringify({ json: null }));
			const r = await fetch("${BASE_PATH}/api/trpc/system.projects?input=" + input, {
				headers: { "x-mfw-key": key },
				signal: AbortSignal.timeout(3000),
			}).catch(() => null);
			const ms = r ? performance.now() - t : -1;
			for (const ac of aborts) ac.abort();
			console.log("control statuses", JSON.stringify(window.__st));
			return { streams: aborts.length, ms, st: window.__st };
		})()`);
		console.log("  control statuses:", JSON.stringify(starved.st));
		console.log(
			`  control: with ${starved.streams} streams open from one page, the same request ${starved.ms < 0 ? "did not answer in 3000 ms" : `took ${starved.ms.toFixed(0)} ms`}`,
		);
		check(
			"control: six streams starve an ordinary request (the problem this fixes)",
			starved.ms < 0 || starved.ms > 1000,
			starved.ms,
		);

		check(
			"the server log has no secret",
			!readFileSync(logFile, "utf8").includes(PASSWORD),
		);
	} finally {
		browser?.proc.kill("SIGKILL");
		if (server) await stopServer(server);
		rmSync(validateTestHome(scratch), { recursive: true, force: true });
	}
	return report("one-stream-smoke");
}

if (import.meta.main) process.exit(await main());
