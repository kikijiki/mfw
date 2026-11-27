import { describe, expect, test } from "bun:test";
import type { AppRouter } from "@mfw/api";
import { createTRPCClient, httpBatchLink } from "@trpc/client";
import { createTRPCOptionsProxy } from "@trpc/tanstack-react-query";
import SuperJSON from "superjson";
import { cursorMoved, readOnSignal } from "./cursorMoves";
import { applySignal } from "./live";
import { type HubTransport, LiveHub, type StreamHandlers } from "./live-hub";
import { catchUpOnReconnect, recordMarkedHere, wroteHere } from "./seen";
import { makeQueryClient } from "./trpc";

/** The owner's seen cursor moved on another device: what this tab re-reads. */

function rig() {
	const client = createTRPCClient<AppRouter>({
		links: [
			httpBatchLink({
				transformer: SuperJSON,
				url: "http://localhost/api/trpc",
			}),
		],
	});
	const queryClient = makeQueryClient();
	const trpc = createTRPCOptionsProxy({ client, queryClient });
	const keys = {
		seen: trpc.lead.seen.queryKey({ project: "harbor" }),
		glance: trpc.lead.glance.queryKey({ project: "harbor" }),
		since: trpc.lead.since.queryKey({ project: "harbor", tzOffsetMin: 0 }),
		other: trpc.lead.seen.queryKey({ project: "orders" }),
	};
	for (const k of Object.values(keys)) queryClient.setQueryData(k, {} as never);
	const stale = () =>
		Object.fromEntries(
			Object.entries(keys).map(([n, k]) => [
				n,
				queryClient.getQueryState(k)?.isInvalidated === true,
			]),
		);
	/** Every invalidation asked of the cache, by procedure. */
	const rounds: string[] = [];
	const real = queryClient.invalidateQueries.bind(queryClient);
	queryClient.invalidateQueries = ((filters, options) => {
		const key = (filters?.queryKey as unknown[] | undefined)?.[0];
		rounds.push((key as string[] | undefined)?.join(".") ?? "everything");
		return real(filters, options);
	}) as typeof queryClient.invalidateQueries;
	const asked = (name: string) => rounds.filter((r) => r === name).length;
	return { queryClient, trpc, stale, asked, rounds };
}

/** The trailing wait a burst must end with, and the longest marks that never pause are held. */
const SIGNAL_QUIET_MS = 250;
const SIGNAL_MAX_WAIT_MS = 1_000;

/** Real time: the quiet gap a burst must end with before it is read. */
const settled = () => Bun.sleep(SIGNAL_QUIET_MS + 80);

const signal = (seq: number) =>
	({ kind: "signal", name: "owner.seen", seq, at: 1 }) as const;

describe("applySignal", () => {
	test("another device's mark: the cursor, the glance and the story are read again, this project only", async () => {
		const r = rig();
		applySignal(r.queryClient, r.trpc, "harbor", signal(40));
		await settled();
		expect(r.stale()).toEqual({
			seen: true,
			glance: true,
			since: true,
			other: false,
		});
	});

	test("this tab's own mark echoes back: the cursor and the glance follow, the story the owner is reading stays", async () => {
		const r = rig();
		recordMarkedHere(r.queryClient, "harbor", 40);
		applySignal(r.queryClient, r.trpc, "harbor", signal(40));
		await settled();
		expect(r.stale()).toEqual({
			seen: true,
			glance: true,
			since: false,
			other: false,
		});
		// a later mark, from another device, is not ours
		applySignal(r.queryClient, r.trpc, "harbor", signal(41));
		await settled();
		expect(r.stale().since).toBe(true);
		// and another project's record is its own
		expect(wroteHere(r.queryClient, "orders", 40)).toBe(false);
	});

	test("a signal it does not know is ignored", async () => {
		const r = rig();
		applySignal(r.queryClient, r.trpc, "harbor", {
			kind: "signal",
			name: "something.else",
			seq: 1,
			at: null,
		} as never);
		await settled();
		expect(r.stale()).toEqual({
			seen: false,
			glance: false,
			since: false,
			other: false,
		});
	});

	test("a burst of 50 marks in 150 ms of real time is read once", async () => {
		const r = rig();
		const started = performance.now();
		for (let i = 0; i < 50; i++) {
			applySignal(r.queryClient, r.trpc, "harbor", signal(100 + i));
			await Bun.sleep(3);
		}
		expect(performance.now() - started).toBeLessThan(900);
		await settled();
		expect([
			r.asked("lead.seen"),
			r.asked("lead.glance"),
			r.asked("lead.since"),
		]).toEqual([1, 1, 1]);
	});

	test("one foreign mark among this tab's own echoes still rewrites the story", async () => {
		const r = rig();
		recordMarkedHere(r.queryClient, "harbor", 40);
		applySignal(r.queryClient, r.trpc, "harbor", signal(41));
		applySignal(r.queryClient, r.trpc, "harbor", signal(40));
		await settled();
		expect(r.asked("lead.since")).toBe(1);
	});

	test("marks that never stop are still read: at most one quiet-less wait of SIGNAL_MAX_WAIT_MS", async () => {
		const r = rig();
		const until = Date.now() + SIGNAL_MAX_WAIT_MS + 300;
		let seq = 0;
		while (Date.now() < until) {
			applySignal(r.queryClient, r.trpc, "harbor", signal(++seq));
			await Bun.sleep(SIGNAL_QUIET_MS / 3);
		}
		expect(r.asked("lead.seen")).toBeGreaterThanOrEqual(1);
		expect(r.asked("lead.seen")).toBeLessThanOrEqual(2);
		await settled();
	});

	test("two desks are coalesced each on their own", async () => {
		const r = rig();
		applySignal(r.queryClient, r.trpc, "harbor", signal(1));
		applySignal(r.queryClient, r.trpc, "orders", signal(1));
		await settled();
		expect(r.asked("lead.seen")).toBe(2);
	});
});

describe("the cursor read by a screen has moved: is anything left to read again?", () => {
	test("asked once per desk, however many parts of the page hold the cursor", () => {
		const r = rig();
		// the first read of the page is not a move
		expect(cursorMoved(r.queryClient, "harbor", 10)).toBe(false);
		expect(cursorMoved(r.queryClient, "harbor", 10)).toBe(false);
		// the lead's side and the since screen both see 30: one of them acts
		expect(cursorMoved(r.queryClient, "harbor", 30)).toBe(true);
		expect(cursorMoved(r.queryClient, "harbor", 30)).toBe(false);
		// each desk on its own
		expect(cursorMoved(r.queryClient, "orders", 30)).toBe(false);
	});

	test("a move the live signal already had read is not read a second time", async () => {
		const r = rig();
		cursorMoved(r.queryClient, "harbor", 10);
		applySignal(r.queryClient, r.trpc, "harbor", signal(40));
		await settled();
		expect(cursorMoved(r.queryClient, "harbor", 40)).toBe(false);
		readOnSignal(r.queryClient, "harbor", 40);
		// a later move this tab only learns from its poll still is
		expect(cursorMoved(r.queryClient, "harbor", 41)).toBe(true);
	});

	test("a poll that gets there before the quiet gap ends acts itself", () => {
		const r = rig();
		cursorMoved(r.queryClient, "harbor", 10);
		applySignal(r.queryClient, r.trpc, "harbor", signal(40));
		expect(cursorMoved(r.queryClient, "harbor", 40)).toBe(true);
	});
});

describe("the stream came back: a mark made meanwhile was never sent here", () => {
	/** The real hub on a transport the test drives; every timer waits for the test. */
	function stream() {
		let handlers: StreamHandlers | null = null;
		let refuse: unknown = null;
		const timers: Array<() => void> = [];
		const transport: HubTransport = {
			open(h) {
				handlers = h;
				return { close: () => {} };
			},
			async setTopics() {
				if (refuse) throw refuse;
			},
		};
		const hub = new LiveHub(transport, {
			random: () => 0.5,
			setTimer: (fn) => timers.push(fn),
			clearTimer: () => {},
			onUnauthorized: () => () => {},
		});
		const tick = async () => {
			for (const fn of timers.splice(0)) fn();
			await Bun.sleep(0);
		};
		return {
			hub,
			tick,
			refuse: (e: unknown) => {
				refuse = e;
			},
			hello: async (id: string) => {
				handlers?.onFrame({ kind: "hello", streamId: id, ts: 0 });
				await tick();
			},
			drop: async () => {
				handlers?.onDown(new Error("gone"));
				await tick();
			},
		};
	}
	const counts = (r: ReturnType<typeof rig>) => [
		r.asked("lead.seen"),
		r.asked("lead.glance"),
		r.asked("lead.since"),
	];

	test("every comeback reads the cursor, the glance and the story of every desk, whatever else was just read", async () => {
		const r = rig();
		const s = stream();
		s.hub.events("harbor", 0, () => {});
		const stop = catchUpOnReconnect(s.hub, r.queryClient, r.trpc, [
			"harbor",
			"orders",
		]);
		await s.hello("a");
		expect(counts(r)).toEqual([0, 0, 0]);
		// a long outage: the page refetches everything as the state turns, before the new stream has taken the set
		await s.drop();
		void r.queryClient.invalidateQueries();
		await s.hello("b");
		expect(counts(r)).toEqual([2, 2, 2]);
		expect(r.stale()).toEqual({
			seen: true,
			glance: true,
			since: true,
			other: true,
		});
		// and the next comeback is read too
		await s.drop();
		await s.hello("c");
		expect(counts(r)).toEqual([4, 4, 4]);
		stop();
		await s.drop();
		await s.hello("d");
		expect(counts(r)).toEqual([4, 4, 4]);
	});

	test("a resubscription that fails is read when one succeeds, and suppresses nothing after", async () => {
		const r = rig();
		const s = stream();
		s.hub.events("harbor", 0, () => {});
		catchUpOnReconnect(s.hub, r.queryClient, r.trpc, ["harbor"]);
		await s.hello("a");
		await s.drop();
		// the new stream's topic call is lost with it: the hub starts over
		s.refuse({ data: { code: "NOT_FOUND" } });
		await s.hello("b");
		await s.tick();
		expect(counts(r)).toEqual([0, 0, 0]);
		s.refuse(null);
		await s.tick();
		await s.hello("c");
		expect(counts(r)).toEqual([1, 1, 1]);
		await s.drop();
		await s.hello("d");
		expect(counts(r)).toEqual([2, 2, 2]);
	});

	test("the page's channel uses it, with nothing that can skip it", async () => {
		const live = await Bun.file(`${import.meta.dir}/live.ts`).text();
		expect(live).toContain("catchUpOnReconnect(hub, queryClient, trpc, names)");
		expect(live).not.toContain("snapshotTaken");
	});
});
