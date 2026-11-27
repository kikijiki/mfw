/**
 * The since screen's interaction for the screenshots: press "I'm caught up"
 * the way a person does, then look again. The cursor is the throwaway
 * server's, so what comes after is the empty story in the lead's voice.
 */

import type { Browser } from "./browser.ts";
import { ChromeBrowser } from "./chrome.ts";
import { cutProxy } from "./cutProxy.ts";
import { browserSignInScript, trpc } from "./server.ts";

type ActionResult = { skip?: string } | undefined;
type Ctx = { base: string; project: string | null; chrome: string | null };
type Action = (b: Browser, ctx: Ctx) => Promise<ActionResult>;

const READS = ["lead.seen", "lead.glance", "lead.since"] as const;

/** Start counting the page's requests from now. */
const forgetRequests = (b: ChromeBrowser) =>
	b.eval(
		"(performance.setResourceTimingBufferSize(20000), performance.clearResourceTimings(), 1)",
	);

/** When each procedure was asked for, in ms on the page's own clock (a batched request names several). */
function requestTimes(b: ChromeBrowser): Promise<Record<string, number[]>> {
	return b.eval(`(() => {
		const out = {};
		for (const r of performance.getEntriesByType('resource')) {
			const m = /\\/api\\/trpc\\/([^?]+)/.exec(r.name);
			if (!m) continue;
			for (const p of decodeURIComponent(m[1]).split(','))
				(out[p] ||= []).push(Math.round(performance.timeOrigin + r.startTime));
		}
		return out;
	})()`);
}

export function sinceActions(): Record<string, Action> {
	return {
		// Two Chromes on one desk. Device A (this section's) and device B behind a proxy that can be cut.
		async sinceTwoDevices(a, ctx) {
			if (!(a instanceof ChromeBrowser) || !ctx.chrome)
				return { skip: "needs headless Chrome" };
			if (!ctx.project) return { skip: "no project" };
			const project = ctx.project;
			const seen = () =>
				trpc<{ seq: number; latestSeq: number }>(
					ctx.base,
					"lead.seen",
					{ project },
					"query",
				);
			const start = await seen();
			const MARKS = 50;
			if (start.latestSeq - start.seq < MARKS + 1)
				return {
					skip: `only ${start.latestSeq - start.seq} events after the cursor`,
				};
			const proxy = cutProxy(ctx.base);
			const b = new ChromeBrowser();
			try {
				await b.launch({
					binary: ctx.chrome,
					env: { TZ: "UTC", LANG: "en_US.UTF-8" },
				});
				await b.goto(`${proxy.base}/login`);
				if ((await b.eval<number>(browserSignInScript(proxy.base))) !== 200)
					throw new Error("since two devices: B could not sign in");
				await b.goto(`${proxy.base}/p/${project}/since`);
				for (const page of [a, b])
					if (!(await page.waitFor(".dk-since__moment", 20_000)))
						return { skip: "a since screen did not draw" };
				await a.settle(900, 10_000);
				await b.settle(900, 10_000);

				// 1. a burst of marks from elsewhere (neither page's own).
				await forgetRequests(a);
				await forgetRequests(b);
				let to = start.latestSeq - MARKS - 1;
				const t0 = performance.now();
				for (let i = 0; i < MARKS; i++)
					await trpc(ctx.base, "lead.markSeen", { project, seq: ++to });
				const burstMs = Math.round(performance.now() - t0);
				await Bun.sleep(3_000);
				const rounds: string[] = [];
				for (const [name, page] of [
					["A", a],
					["B", b],
				] as const) {
					const times = await requestTimes(page);
					const counts = READS.map((r) => times[r]?.length ?? 0);
					rounds.push(`${name} ${counts.join("/")}`);
					if (counts.some((n) => n < 1))
						throw new Error(
							`since two devices: ${name} did not read ${READS.join("/")} again (${counts.join("/")})`,
						);
					if (counts.some((n) => n > 2))
						throw new Error(
							`since two devices: ${MARKS} marks in ${burstMs} ms made ${name} read ${READS.join("/")} ${counts.join("/")} times`,
						);
				}

				// 2. B is cut off, a mark is made, B comes back.
				proxy.cut();
				await Bun.sleep(2_500);
				await trpc(ctx.base, "lead.markSeen", { project, seq: to + 1 });
				await Bun.sleep(1_000);
				await forgetRequests(b);
				const restored = Date.now();
				proxy.restore();
				let times: Record<string, number[]> = {};
				for (const end = Date.now() + 14_000; Date.now() < end; ) {
					times = await requestTimes(b);
					if (times["live.subscribe"] && READS.every((r) => times[r]?.length))
						break;
					await Bun.sleep(100);
				}
				const subscribed = times["live.subscribe"]?.[0];
				if (subscribed === undefined)
					throw new Error("since two devices: B's stream never came back");
				await Bun.sleep(1_500);
				times = await requestTimes(b);
				const after = READS.map((r) => {
					const first = times[r]?.find((t) => t >= subscribed);
					return first === undefined ? null : first - subscribed;
				});
				if (after.some((ms) => ms === null || ms > 1_000))
					throw new Error(
						`since two devices: after coming back B read ${READS.join("/")} ${after.join("/")} ms after resubscribing (the 15 s poll, not the comeback)`,
					);
				console.log(
					`  since two devices: ${MARKS} marks in ${burstMs} ms -> reads of seen/glance/since: ${rounds.join(", ")}; B cut, marked, restored: stream back after ${subscribed - restored} ms, then seen/glance/since asked ${after.join("/")} ms after resubscribing`,
				);
				return undefined;
			} finally {
				await b.close();
				proxy.stop();
			}
		},
		async sinceEmpty(b, ctx) {
			if (!ctx.project) return { skip: "no project" };
			if (!(await b.waitFor(".dk-since__actions .dk-btn, .dk-empty", 20_000)))
				return { skip: "the since screen did not draw" };
			await b.settle(600, 10_000);
			// Already nothing since: the empty story is what is photographed.
			if (await b.eval<boolean>(`!!document.querySelector('.dk-empty')`))
				return undefined;
			const pressed = await b.eval<boolean>(`(() => {
				const el = document.querySelector('.dk-since__actions .dk-btn[data-variant="primary"]');
				if (!el || el.hasAttribute('disabled')) return false;
				el.click();
				return true;
			})()`);
			if (!pressed) return { skip: "nothing to catch up on" };
			if (!(await b.waitFor(".dk-since__status:not(:empty)", 10_000)))
				return { skip: "the cursor did not move" };
			// Looking again: a fresh load of the screen from the server's cursor.
			await b.goto(`${ctx.base}/p/${ctx.project}/since`);
			if (!(await b.waitFor(".dk-empty", 20_000)))
				return { skip: "the story did not come back empty" };
			await b.settle(600, 10_000);
			return undefined;
		},
	};
}
