import { useQueries, useQuery } from "@tanstack/react-query";
import {
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useSyncExternalStore,
} from "react";
import { type LiveEnvelope, useLive } from "../../lib/live";
import { useTRPC } from "../../lib/trpc";
import { subscribeHidden } from "../motion/visibility";
import { BeatEngine, type EngineSinks } from "./engine";
import { sumCounts, TOTAL_KEY } from "./series";

type OnEnvelope = (l: (e: LiveEnvelope) => void) => () => void;

interface Entry {
	engine: BeatEngine;
	refs: number;
	off: (() => void) | null;
}

/**
 * One engine per (channel, project), shared by every consumer on the desk: the
 * plan, a task screen, the Home strip. So the live channel carries ONE beat
 * listener per project however many components draw from it, and the series
 * survives a move between screens (it is a ring, so it stays small).
 */
const engines = new WeakMap<object, Map<string, Entry>>();

function entryFor(onEnvelope: OnEnvelope, project: string): Entry {
	let byProject = engines.get(onEnvelope);
	if (!byProject) {
		byProject = new Map();
		engines.set(onEnvelope, byProject);
	}
	let e = byProject.get(project);
	if (!e) {
		e = { engine: new BeatEngine({ project }), refs: 0, off: null };
		byProject.set(project, e);
	}
	return e;
}

/** The window the waveform shows (`lead.pulse`'s default: 24 buckets of 30 s). */
const PULSE_WINDOW_MINUTES = 12;

export interface DeskBeats {
	engine: BeatEngine;
}

/**
 * The desk's live beats for one project (LEAD-PLAN 3.8). It listens to the
 * existing live channel through its `onEnvelope` (never a subscription of its
 * own), seeds the waveforms from `lead.pulse` once (and again after the
 * channel's own full refresh), freezes everything when the channel is offline
 * and holds every beat while the tab is hidden.
 *
 * `sinks.refetch` is called (batched) when the plan's data may have changed.
 */
export function useDeskBeats(
	project: string,
	sinks: EngineSinks = {},
): DeskBeats {
	const live = useLive();
	const { onEnvelope } = live;
	const { engine } = entryFor(onEnvelope, project);
	const latest = useRef(sinks);
	latest.current = sinks;

	useEffect(() => {
		const e = entryFor(onEnvelope, project);
		e.refs += 1;
		if (e.refs === 1) e.off = e.engine.attach(onEnvelope);
		const prev = e.engine.sinks;
		e.engine.sinks = { refetch: () => latest.current.refetch?.() };
		return () => {
			e.engine.sinks = prev;
			e.refs -= 1;
			if (e.refs === 0) {
				e.off?.();
				e.off = null;
			}
		};
	}, [onEnvelope, project]);

	const offline = live.status === "offline";
	useEffect(() => {
		engine.setOnline(!offline);
	}, [engine, offline]);

	useEffect(() => {
		engine.setHidden(typeof document !== "undefined" && document.hidden);
		return subscribeHidden((hidden) => engine.setHidden(hidden));
	}, [engine]);

	// The waveforms' first fill. After that the channel's events keep them; a
	// reconnect invalidates every query, which reads this once more.
	const trpc = useTRPC();
	const pulse = useQuery({
		...trpc.lead.pulse.queryOptions({
			project,
			windowMinutes: PULSE_WINDOW_MINUTES,
		}),
		staleTime: Number.POSITIVE_INFINITY,
		refetchOnWindowFocus: false,
		refetchOnReconnect: false,
	});
	const seeded = useRef<unknown>(null);
	useEffect(() => {
		if (pulse.data && seeded.current !== pulse.data) {
			seeded.current = pulse.data;
			engine.seed(pulse.data);
		}
	}, [engine, pulse.data]);

	return { engine };
}

/** The beat counter of one card: it rises by one for each ripple that should play. */
export function useNodeBeat(engine: BeatEngine, id: string): number {
	const sub = useCallback(
		(cb: () => void) => engine.subscribe(`beat:${id}`, cb),
		[engine, id],
	);
	return useSyncExternalStore(
		sub,
		() => engine.beatOf(id),
		() => 0,
	);
}

/** The landing counter of one card. */
export function useNodeLand(engine: BeatEngine, id: string): number {
	const sub = useCallback(
		(cb: () => void) => engine.subscribe(`land:${id}`, cb),
		[engine, id],
	);
	return useSyncExternalStore(
		sub,
		() => engine.landOf(id),
		() => 0,
	);
}

export interface SeriesView {
	counts: number[];
	/** The channel is down: the bars are as of the last word, dimmed, and do not move. */
	frozen: boolean;
	/** This render is only time passing (no new event): the bars slide without the tick animation. */
	still: boolean;
}

/**
 * The slot a strip ends at. In the browser it is ALWAYS the engine's corrected
 * clock (the daemon's, learned from `lead.pulse`): events carry the daemon's
 * time, so reading the browser's clock would put a live event buckets away from
 * the right edge whenever the two disagree. `now` (the screen's own, browser
 * clock) is only the server render's fallback, where no engine has been seeded.
 */
export function seriesSlot(
	engine: BeatEngine,
	now: number | undefined,
	server: boolean = typeof window === "undefined",
): number {
	return server && now !== undefined
		? engine.series.slotOf(now)
		: engine.endSlot();
}

/**
 * One series (`run:<id>`, `task:<id>` or `total`), re-read when its cells
 * change (at most once per 800 ms) and when the clock moves a slot. `now` is
 * the server render's fallback only (see `seriesSlot`).
 */
export function useSeries(
	engine: BeatEngine,
	key: string,
	now?: number,
): SeriesView {
	const subKey = useCallback(
		(cb: () => void) => engine.subscribe(key, cb),
		[engine, key],
	);
	const subAll = useCallback(
		(cb: () => void) => engine.subscribeAll(cb),
		[engine],
	);
	useSyncExternalStore(
		subKey,
		() => engine.series.version(key),
		() => 0,
	);
	useSyncExternalStore(
		subAll,
		() => engine.statusVersion(),
		() => 0,
	);
	const slot = seriesSlot(engine, now);
	const version = engine.series.version(key);
	const last = useRef({ version, slot });
	const still = last.current.version === version && last.current.slot !== slot;
	last.current = { version, slot };
	return { counts: engine.counts(key, slot), frozen: engine.isFrozen, still };
}

/**
 * The pulse of several desks added up (the meeting view and the Home strip):
 * one engine per project, each one listener on the channel, each seeded from
 * `lead.pulse`. Re-read when any desk's total changes (at most once per 800 ms
 * each); frozen when the channel is down.
 */
export function useDeskPulse(
	projects: readonly string[],
	now?: number,
): { counts: number[]; frozen: boolean; still: boolean } {
	const live = useLive();
	const { onEnvelope } = live;
	const names = [...new Set(projects)].sort();
	const key = names.join("\n");
	// biome-ignore lint/correctness/useExhaustiveDependencies: the joined names are the identity of the set
	const engines = useMemo(
		() => names.map((p) => entryFor(onEnvelope, p).engine),
		[onEnvelope, key],
	);

	// biome-ignore lint/correctness/useExhaustiveDependencies: the joined names are the identity of the set
	useEffect(() => {
		const entries = names.map((p) => entryFor(onEnvelope, p));
		for (const e of entries) {
			e.refs += 1;
			if (e.refs === 1) e.off = e.engine.attach(onEnvelope);
		}
		return () => {
			for (const e of entries) {
				e.refs -= 1;
				if (e.refs === 0) {
					e.off?.();
					e.off = null;
				}
			}
		};
	}, [onEnvelope, key]);

	const offline = live.status === "offline";
	// biome-ignore lint/correctness/useExhaustiveDependencies: the joined names are the identity of the set
	useEffect(() => {
		for (const e of engines) e.setOnline(!offline);
	}, [key, offline]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: the joined names are the identity of the set
	useEffect(() => {
		const apply = (hidden: boolean) => {
			for (const e of engines) e.setHidden(hidden);
		};
		apply(typeof document !== "undefined" && document.hidden);
		return subscribeHidden(apply);
	}, [key]);

	const trpc = useTRPC();
	const reads = useQueries({
		queries: names.map((project) => ({
			...trpc.lead.pulse.queryOptions({
				project,
				windowMinutes: PULSE_WINDOW_MINUTES,
			}),
			staleTime: Number.POSITIVE_INFINITY,
			refetchOnWindowFocus: false,
			refetchOnReconnect: false,
		})),
	});
	const seeded = useRef(new WeakSet<object>());
	useEffect(() => {
		reads.forEach((r, i) => {
			const data = r.data;
			const engine = engines[i];
			if (data && engine && !seeded.current.has(data)) {
				seeded.current.add(data);
				engine.seed(data);
			}
		});
	}, [reads, engines]);

	const subscribe = useCallback(
		(cb: () => void) => {
			const offs = engines.flatMap((e) => [
				e.subscribe(TOTAL_KEY, cb),
				e.subscribeAll(cb),
			]);
			return () => {
				for (const off of offs) off();
			};
		},
		[engines],
	);
	useSyncExternalStore(
		subscribe,
		() =>
			engines
				.map((e) => `${e.series.version(TOTAL_KEY)}:${e.statusVersion()}`)
				.join(","),
		() => "",
	);
	const { counts, frozen, slotSig } = pulseOf(engines, now);
	const last = useRef("");
	const sig = engines.map((e) => `${e.series.version(TOTAL_KEY)}`).join(",");
	const still =
		last.current.startsWith(`${sig}|`) && last.current !== `${sig}|${slotSig}`;
	last.current = `${sig}|${slotSig}`;
	return { counts, frozen, still };
}

/**
 * What `useDeskPulse` shows, as a plain function: each desk's total series,
 * read at that desk's own corrected clock, added bucket by bucket; frozen only
 * when every desk's channel is down (one live desk keeps the pulse moving).
 */
export function pulseOf(
	engines: readonly BeatEngine[],
	now?: number,
	server?: boolean,
): { counts: number[]; frozen: boolean; slotSig: string } {
	const slot = (e: BeatEngine) => seriesSlot(e, now, server);
	return {
		counts: sumCounts(engines.map((e) => e.counts(TOTAL_KEY, slot(e)))),
		frozen: engines.length > 0 && engines.every((e) => e.isFrozen),
		slotSig: engines.map(slot).join(","),
	};
}
