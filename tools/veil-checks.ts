/**
 * The veil and sign-out across tabs, in a real browser. Run by
 * `navigation-smoke.ts`, on its server, its Chrome and its relay:
 *
 *  - a hidden tab whose stream was paused is veiled from the first moment of
 *    its return until the session is confirmed: how long, on a normal and on a
 *    1,000 ms network, with what each frame shows;
 *  - coming back, it reads what is on screen again even when nothing happened;
 *  - the server cannot be asked: the veil stays, says so after 3 s, and "Try
 *    again" (a real click) lifts it;
 *  - the session was ended from another browser (sign out everywhere, a
 *    password change): the desk is never shown, its text is gone from the page
 *    while sign-in is still loading, and the tab ends on sign-in;
 *  - "Sign out" in one tab takes a hidden tab to sign-in without anyone
 *    looking at it.
 */
import { BASE_PATH, browserLogin, type Cdp } from "./browser-harness.ts";
import type { Frame, Tab } from "./navigation-smoke.ts";

/** One round trip of the slowed network. */
const RTT_MS = 1_000;
/** The veil's longest stay on an unslowed network. */
const NORMAL_VEIL_MS = 150;
/** Room for the browser's own work on top of the round trip. */
const SLACK_MS = 250;
const SIGNED_OUT_LIMIT_MS = 15_000;
const CHECKING = "One moment, checking you're still signed in.";
const UNREACHABLE = "I can't reach mfw to check you're signed in.";

export interface VeilContext {
	check(name: string, ok: boolean, detail?: unknown): void;
	/** `delay` is one way: a round trip is twice it. */
	relay: { delay: number; readonly open: number };
	openTab(): Promise<Tab>;
	fullLoad(tab: Tab, url: string): Promise<number | null>;
	until(page: Cdp, expression: string, limit: number): Promise<number | null>;
	url(path: string): string;
	/** The server without the relay: what another machine would ask. */
	direct: string;
	desks: string[];
	tasks: string[];
	password: string;
}

const shows = (frames: Frame[]) =>
	frames
		.map(
			(f) =>
				`+${f.at}${f.at === "frame" ? "" : " ms"}: ${f.desk ? "desk" : f.veil ? "veil" : "neither"}`,
		)
		.join(", ");

const deskShown = `(() => { const d = document.querySelector(".dk-desk"); return !!d && d.checkVisibility({ checkVisibilityCSS: true }); })()`;
const holds = (needle: string) =>
	`!!document.body && document.body.textContent.includes(${JSON.stringify(needle)})`;

/** Another browser's session, signed in with `password`. */
async function otherSession(ctx: VeilContext, password: string) {
	const res = await fetch(`${ctx.direct}${BASE_PATH}/api/auth/login`, {
		method: "POST",
		headers: { "content-type": "application/json", "x-mfw-auth": "1" },
		body: JSON.stringify({ password }),
	});
	const key = ((await res.json()) as { requestKey: string }).requestKey;
	const cookie =
		(res.headers.getSetCookie().find((c) => !/Max-Age=0/i.test(c)) ?? "").split(
			";",
		)[0] ?? "";
	return { cookie, "x-mfw-key": key, origin: ctx.direct };
}

async function click(page: Cdp, element: string): Promise<boolean> {
	const at = await page.eval<{ x: number; y: number } | null>(
		`(() => { const e = ${element}; if (!e) return null; e.scrollIntoView({ block: "center" }); const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`,
	);
	if (!at) return false;
	for (const type of ["mousePressed", "mouseReleased"])
		await page.send("Input.dispatchMouseEvent", {
			type,
			...at,
			button: "left",
			clickCount: 1,
		});
	return true;
}

export async function veilChecks(ctx: VeilContext): Promise<void> {
	const { check, relay, until, url } = ctx;
	const desk = (i: number) => ctx.desks[i] as string;
	const taskPath = (i: number) => `/p/${desk(i)}/tasks/${ctx.tasks[i]}`;
	const card = (i: number) => `first card of ${desk(i)}`;
	const opened: Tab[] = [];
	let password = ctx.password;

	const signIn = async () => {
		const tab = await ctx.openTab();
		await tab.page.send("Page.navigate", { url: url("/login") });
		// a browser still signed in leaves the sign-in page by itself
		await Bun.sleep(1200);
		if ((await tab.page.eval<string>("location.pathname")).endsWith("/login"))
			await browserLogin(tab.page, password);
		await tab.page.send("Page.close");
	};
	/** A tab loaded on `path`. Opening the next one pauses it. */
	const loaded = async (path: string) => {
		const tab = await ctx.openTab();
		opened.push(tab);
		await ctx.fullLoad(tab, url(path));
		return tab;
	};
	/** Bring a tab to the front; resolves once it has logged its frames. */
	const comeBack = async (tab: Tab, watchMs: number) => {
		tab.frames.length = 0;
		tab.uncovered.length = 0;
		tab.requests.clear();
		const t0 = performance.now();
		await tab.page.send("Page.bringToFront");
		return {
			t0,
			at: async (ms: number) => {
				const wait = ms - (performance.now() - t0);
				if (wait > 0) await Bun.sleep(wait);
			},
			done: async () => {
				const wait = watchMs - (performance.now() - t0);
				if (wait > 0) await Bun.sleep(wait);
			},
			since: () => performance.now() - t0,
		};
	};
	const veiledWhileHidden = (tab: Tab) =>
		tab.page.eval<boolean>(
			`document.visibilityState === "hidden" && document.documentElement.hasAttribute("data-away") && !(${deskShown})`,
		);

	await signIn();

	// -- a session that is still good ------------------------------------------
	console.log("the veil on a return, still signed in");
	const kept = await loaded(taskPath(3));
	const unreachable = await loaded(taskPath(4));
	const front = await loaded(`/p/${desk(0)}`);
	await Bun.sleep(500);
	check(
		"a tab whose stream is paused is veiled while still hidden",
		(await veiledWhileHidden(kept)) &&
			(await veiledWhileHidden(unreachable)) &&
			relay.open === 1,
		relay.open,
	);

	for (const slow of [false, true]) {
		const label = slow ? `${RTT_MS} ms round trip` : "normal network";
		if (slow) {
			await front.page.send("Page.bringToFront");
			await Bun.sleep(1500);
		}
		relay.delay = slow ? RTT_MS / 2 : 0;
		const back = await comeBack(kept, slow ? 3_500 : 1_500);
		await back.done();
		const lifted = kept.uncovered[0] ?? null;
		console.log(
			`    ${label}: ${shows(kept.frames)}; desk first shown at ${lifted?.toFixed(0)} ms`,
		);
		check(
			`${label}: the first moment of the return is the veil, not the desk`,
			kept.frames.length > 1 &&
				kept.frames.slice(0, 2).every((f) => !f.desk && f.veil === CHECKING),
			JSON.stringify(kept.frames.slice(0, 2)),
		);
		const limit = slow ? RTT_MS + SLACK_MS : NORMAL_VEIL_MS;
		check(
			`${label}: the veil lifts after one question (${lifted?.toFixed(0)} ms, limit ${limit} ms)`,
			lifted !== null && lifted < limit,
			lifted,
		);
		if (slow)
			check(
				`${label}: and not before the server could have answered`,
				lifted !== null && lifted >= RTT_MS - 20,
				lifted,
			);
		check(
			`${label}: it never said it could not reach mfw`,
			kept.frames.every((f) => f.veil !== UNREACHABLE),
			shows(kept.frames),
		);
		const asked = [...kept.requests.values()].filter((r) =>
			/\/api\/auth\/state/.test(r.url),
		).length;
		check(`${label}: it asked once (${asked})`, asked === 1, asked);

		if (!slow) {
			// Nothing was published while it was hidden: only the resume can have
			// made it read these again (no event invalidates the project list).
			const reads = [...kept.requests.values()]
				.filter((r) => /\/api\/trpc\//.test(r.url))
				.flatMap((r) =>
					(r.url.split("/api/trpc/")[1] ?? "").split("?")[0]?.split(","),
				)
				.filter((p) => p && !p.startsWith("live."));
			const count = (name: string) => reads.filter((p) => p === name).length;
			check(
				`back with nothing new, it reads the screen again (${reads.length} queries, the project list ${count("system.projects")} time)`,
				count("system.projects") === 1 && count("lead.task") >= 1,
				reads.join(),
			);
			// The title's needs-you count is one of these: it is as of the pause
			// until now.
			const calls = [...kept.requests.values()].filter(
				(r) => /\/api\/trpc\//.test(r.url) && !/live\.stream/.test(r.url),
			);
			const last = Math.max(
				...calls.map((r) => (r.end ?? Number.POSITIVE_INFINITY) - back.t0),
			);
			check(
				`every one of those reads is answered within 1 s of the return (last at ${last.toFixed(0)} ms)`,
				calls.length > 0 && last < 1_000,
				calls
					.filter((r) => !r.done)
					.map((r) => r.url)
					.join(),
			);
		}
		relay.delay = 0;
	}

	// -- the server cannot be asked ----------------------------------------------
	console.log("the veil when mfw cannot be reached");
	await unreachable.page.send("Network.setBlockedURLs", {
		urls: ["*/api/auth/state*"],
	});
	const lost = await comeBack(unreachable, 4_500);
	await lost.at(2_500);
	const calm = await unreachable.page.eval<string>(
		`document.querySelector(".dk-away")?.textContent ?? ""`,
	);
	await lost.done();
	const after = await unreachable.page.eval<{
		said: string;
		button: boolean;
		shown: boolean;
	}>(
		`({ said: document.querySelector(".dk-away p")?.textContent ?? "", button: !!document.querySelector(".dk-away button"), shown: ${deskShown} })`,
	);
	check("at 2.5 s the line is still the calm one", calm === CHECKING, calm);
	check(
		'after 3 s the veil is still there, says it cannot reach mfw, and offers "Try again"',
		after.said === UNREACHABLE && after.button && !after.shown,
		JSON.stringify(after),
	);
	check(
		"the desk was not shown in any frame meanwhile",
		unreachable.uncovered.length === 0 &&
			unreachable.frames.every((f) => !f.desk),
		shows(unreachable.frames),
	);
	await unreachable.page.send("Network.setBlockedURLs", { urls: [] });
	await click(unreachable.page, `document.querySelector(".dk-away button")`);
	check(
		'"Try again" lifts the veil once the server answers',
		(await until(unreachable.page, deskShown, 3_000)) !== null &&
			!(await unreachable.page.eval<boolean>(
				`!!document.querySelector(".dk-away")`,
			)),
	);
	for (const tab of opened.splice(0)) await tab.page.send("Page.close");

	// -- ended from another browser while the tab was hidden ---------------------
	const revokedReturn = async (
		label: string,
		path: string,
		needle: string,
		end: () => Promise<Response>,
	) => {
		console.log(`revoked while hidden: ${label}`);
		await signIn();
		const tab = await loaded(path);
		await until(tab.page, holds(needle), 4_000);
		const had = await tab.page.eval<boolean>(holds(needle));
		await loaded(`/p/${desk(0)}`);
		await Bun.sleep(500);
		check(
			`${label}: the tab held the desk's text, and is hidden and veiled`,
			had && (await veiledWhileHidden(tab)),
			had,
		);
		const ended = await end();
		check(`${label}: another browser ends it`, ended.ok, ended.status);
		await Bun.sleep(1_000);
		await tab.page.eval(`window.__tellWhenGone(${JSON.stringify(needle)})`);
		tab.wiped.length = 0;
		relay.delay = RTT_MS / 2;
		const started = Date.now();
		const back = await comeBack(tab, 3_500);
		const reached = await until(
			tab.page,
			`location.pathname.endsWith("/login")`,
			SIGNED_OUT_LIMIT_MS,
		);
		const total = reached === null ? null : back.since();
		await back.done();
		relay.delay = 0;
		const wiped = tab.wiped[0] === undefined ? null : tab.wiped[0] - started;
		console.log(
			`    ${RTT_MS} ms round trip: ${shows(tab.frames)}; page text wiped at ${wiped} ms; sign-in answering at ${total?.toFixed(0)} ms`,
		);
		check(
			`${label}: the desk is not shown in any frame`,
			tab.frames.length > 1 &&
				tab.frames.every((f) => !f.desk) &&
				tab.uncovered.length === 0,
			`${shows(tab.frames)} / ${tab.uncovered.join()}`,
		);
		check(
			`${label}: the desk's text leaves the page after one round trip (${wiped} ms), before sign-in has loaded`,
			wiped !== null && wiped < RTT_MS + SLACK_MS,
			wiped,
		);
		check(`${label}: the tab ends on sign-in`, reached !== null, total);
		for (const t of opened.splice(0)) await t.page.send("Page.close");
	};
	await revokedReturn(
		"sign out everywhere, on a task",
		taskPath(3),
		card(3),
		async () =>
			fetch(`${ctx.direct}${BASE_PATH}/api/auth/sign-out-everywhere`, {
				method: "POST",
				headers: await otherSession(ctx, password),
			}),
	);
	const changed = "another navigation smoke passphrase";
	await revokedReturn(
		"password change, on since you left",
		`/p/${desk(3)}/since`,
		desk(3),
		async () => {
			const res = await fetch(`${ctx.direct}${BASE_PATH}/api/auth/password`, {
				method: "POST",
				headers: {
					...(await otherSession(ctx, password)),
					"content-type": "application/json",
					"x-mfw-auth": "1",
				},
				body: JSON.stringify({
					current: password,
					next: changed,
					passkeys: "revoke-all",
				}),
			});
			if (res.ok) password = changed;
			return res;
		},
	);

	// -- signed out in another tab of this browser -------------------------------
	console.log("signed out in another tab");
	await signIn();
	const behind = await loaded(taskPath(3));
	await until(behind.page, holds(card(3)), 4_000);
	const settings = await loaded("/settings");
	await Bun.sleep(600);
	check(
		"the other tab is hidden, veiled and holds the desk's text",
		(await veiledWhileHidden(behind)) &&
			(await behind.page.eval<boolean>(holds(card(3)))),
	);
	const button = `[...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "Sign out")`;
	await until(settings.page, button, 4_000);
	await behind.page.eval(`window.__tellWhenGone(${JSON.stringify(card(3))})`);
	behind.wiped.length = 0;
	behind.frames.length = 0;
	relay.delay = RTT_MS / 2;
	const t0 = performance.now();
	const clicked = Date.now();
	check(
		'"Sign out" is pressed in the front tab',
		await click(settings.page, button),
	);
	let gone: number | null = null;
	let stillHidden = true;
	while (performance.now() - t0 < SIGNED_OUT_LIMIT_MS && gone === null) {
		const now = await behind.page
			.eval<{ path: string; hidden: boolean }>(
				`({ path: location.pathname, hidden: document.visibilityState === "hidden" })`,
			)
			.catch(() => null);
		if (now) {
			stillHidden &&= now.hidden;
			if (now.path.endsWith("/login")) gone = performance.now() - t0;
		}
		await Bun.sleep(50);
	}
	relay.delay = 0;
	const wiped =
		behind.wiped[0] === undefined ? null : behind.wiped[0] - clicked;
	check(
		`the hidden tab's page is wiped at once (${wiped} ms after the click; signing out itself is one ${RTT_MS} ms round trip)`,
		wiped !== null && wiped < RTT_MS + 2 * SLACK_MS,
		wiped,
	);
	check(
		`and it goes to sign-in within ${SIGNED_OUT_LIMIT_MS / 1000} s without being looked at (${gone?.toFixed(0)} ms)`,
		gone !== null && stillHidden,
		`${gone} ${stillHidden}`,
	);
	check(
		"no event connection is left",
		(await until(
			settings.page,
			`location.pathname.endsWith("/login")`,
			5_000,
		)) !== null && relay.open === 0,
		relay.open,
	);
	for (const t of opened.splice(0)) await t.page.send("Page.close");
}
