import { describe, expect, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { refetchAfterPause } from "./live";
import { followPage, type LifecycleHub, type PageHost } from "./live-lifecycle";

function rig(visibility: "visible" | "hidden" = "visible") {
	const calls: string[] = [];
	let dial: () => void = () => {};
	const hub: LifecycleHub = {
		pause: (r) => calls.push(`pause:${r}`),
		unpause: (r) => calls.push(`unpause:${r}`),
		setHidden: (h, o) => calls.push(`hidden:${h}${o?.now ? ":now" : ""}`),
		yieldIfHidden: () => calls.push("yield"),
		onDial: (fn) => {
			dial = fn;
			return () => {
				dial = () => {};
			};
		},
	};
	const win = new EventTarget();
	const doc = Object.assign(new EventTarget(), {
		visibilityState: visibility as DocumentVisibilityState,
	});
	const channels: Array<{
		posted: unknown[];
		closed: boolean;
		onmessage: ((e: { data: unknown }) => void) | null;
	}> = [];
	const host: PageHost = {
		window: win,
		document: doc,
		openChannel: () => {
			const c = {
				posted: [] as unknown[],
				closed: false,
				onmessage: null as ((e: { data: unknown }) => void) | null,
				postMessage(m: unknown) {
					if (this.closed) throw new Error("closed channel");
					this.posted.push(m);
				},
				close() {
					this.closed = true;
				},
			};
			channels.push(c);
			return c;
		},
	};
	const stop = followPage(hub, host);
	const fire = (target: EventTarget, type: string) =>
		target.dispatchEvent(new Event(type));
	return {
		calls,
		channels,
		stop,
		dial: () => dial(),
		win: (type: string) => fire(win, type),
		doc: (type: string) => fire(doc, type),
		see: (v: "visible" | "hidden") => {
			doc.visibilityState = v;
			fire(doc, "visibilitychange");
		},
		open: () => channels.filter((c) => !c.closed),
	};
}

describe("page events become hub calls", () => {
	test("pagehide pauses, persisted or not", () => {
		const r = rig();
		r.win("pagehide");
		expect(r.calls).toEqual(["pause:page"]);
	});

	test("pageshow clears the page and the freeze, and re-reads visibility", () => {
		const r = rig();
		r.win("pagehide");
		r.calls.length = 0;
		r.win("pageshow");
		expect(r.calls).toEqual(["unpause:page", "unpause:frozen", "hidden:false"]);
	});

	test("freeze and resume", () => {
		const r = rig();
		r.doc("freeze");
		r.doc("resume");
		expect(r.calls).toEqual(["pause:frozen", "unpause:frozen"]);
	});

	test("visibility changes are passed on", () => {
		const r = rig();
		r.see("hidden");
		r.see("visible");
		expect(r.calls).toEqual(["hidden:true", "hidden:false"]);
	});

	test("a page that loads hidden lets go at once", () => {
		expect(rig("hidden").calls).toEqual(["hidden:true:now"]);
	});

	test("after stop() nothing is passed on and the channel is closed", () => {
		const r = rig();
		r.stop();
		r.win("pagehide");
		r.see("hidden");
		expect(r.calls).toEqual([]);
		expect(r.open()).toHaveLength(0);
	});
});

describe("asking hidden tabs for room", () => {
	test("a visible tab that dials says so; a hidden one does not", () => {
		const r = rig();
		r.dial();
		expect(r.open()[0]?.posted).toEqual(["claim"]);
		r.see("hidden");
		r.dial();
		expect(r.open()[0]?.posted).toEqual(["claim"]);
	});

	test("a claim from another tab asks the hub to yield; other messages do nothing", () => {
		const r = rig();
		r.open()[0]?.onmessage?.({ data: "claim" });
		r.open()[0]?.onmessage?.({ data: { kind: "something else" } });
		expect(r.calls).toEqual(["yield"]);
	});

	// Chrome evicts a cached page that a BroadcastChannel message reaches.
	test("a left page closes the channel, and opens a new one when it is back", () => {
		const r = rig();
		r.win("pagehide");
		expect(r.open()).toHaveLength(0);
		r.dial(); // nothing to say it on, and nothing thrown
		r.win("pageshow");
		expect(r.open()).toHaveLength(1);
		r.dial();
		expect(r.open()[0]?.posted).toEqual(["claim"]);
		r.win("pageshow");
		expect(r.open()).toHaveLength(1);
	});

	test("a browser without BroadcastChannel still gets the page events", () => {
		const calls: string[] = [];
		const win = new EventTarget();
		followPage(
			{
				pause: (x) => calls.push(x),
				unpause: () => {},
				setHidden: () => {},
				yieldIfHidden: () => {},
				onDial: () => () => {},
			},
			{
				window: win,
				document: Object.assign(new EventTarget(), {
					visibilityState: "visible" as const,
				}),
				openChannel: () => null,
			},
		);
		win.dispatchEvent(new Event("pagehide"));
		expect(calls).toEqual(["page"]);
	});
});

describe("reading the screen again after a pause", () => {
	test("what is on screen is refetched, except a transcript snapshot (it catches up from its offset)", async () => {
		const queryClient = new QueryClient();
		const trpc = {
			runs: { entries: { pathKey: () => [["runs", "entries"]] } },
		} as never;
		const keys = [
			[["tasks", "list"], { input: { project: "p1" } }],
			[["runs", "get"], { input: { project: "p1", runId: "r" } }],
			[["runs", "entries"], { input: { project: "p1", runId: "r" } }],
		];
		for (const key of keys) queryClient.setQueryData(key, 1);
		refetchAfterPause(queryClient, trpc);
		await Promise.resolve();
		expect(
			keys.map((k) => queryClient.getQueryState(k)?.isInvalidated),
		).toEqual([true, true, false]);
	});
});
