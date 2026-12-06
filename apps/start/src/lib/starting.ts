/**
 * The browser's side of a server that is still starting: how a desk already
 * open comes to know it, and how the starting screen asks until it is over.
 */

import type { AppRouter } from "@mfw/api";
import type { StartingView } from "@mfw/daemon/boot-progress";
import { PLAIN } from "@mfw/daemon/lead/plain-errors";
import type { TRPCLink } from "@trpc/client";
import { observable } from "@trpc/server/observable";
import { useEffect } from "react";
import { authedFetch } from "./auth-client";

/** The transport code a server with no engine yet answers every call with. */
export const isStillStarting = (error: unknown): boolean =>
	(error as { data?: { code?: unknown } } | null | undefined)?.data?.code ===
	"SERVICE_UNAVAILABLE";

const listeners = new Set<() => void>();

export function onStillStarting(listener: () => void): () => void {
	listeners.add(listener);
	return () => void listeners.delete(listener);
}

/** Notices that answer on any call, and passes everything on unchanged. */
export const startingLink: TRPCLink<AppRouter> =
	() =>
	({ op, next }) =>
		observable((observer) =>
			next(op).subscribe({
				next: (value) => observer.next(value),
				error: (error) => {
					if (isStillStarting(error))
						for (const listener of listeners) listener();
					observer.error(error);
				},
				complete: () => observer.complete(),
			}),
		);

/** Where the start is, or null once the server has started. */
export async function readStarting(
	signal?: AbortSignal,
): Promise<StartingView | null> {
	const base = `/${import.meta.env?.BASE_URL ?? "/"}/`.replace(/\/{2,}/g, "/");
	const res = await authedFetch(`${base}api/starting`, {
		cache: "no-store",
		signal,
	});
	if (!res.ok) throw new Error(`asking about the start failed (${res.status})`);
	return ((await res.json()) as { starting: StartingView | null }).starting;
}

const backListeners = new Set<() => void>();

/** Told when a server that was being waited for has answered that it started. */
export function onServerBack(listener: () => void): () => void {
	backListeners.add(listener);
	return () => void backListeners.delete(listener);
}

export function tellServerBack(): void {
	for (const listener of [...backListeners]) listener();
}

/** Lets go of what was refused because mfw was starting, once it has started: left standing, it would go on saying so. */
export function useForgetOnceStarted(failed: unknown, forget: () => void) {
	const held = failed === PLAIN.stillStarting || isStillStarting(failed);
	useEffect(() => (held ? onServerBack(forget) : undefined));
}

const ASK_EVERY_MS = 1_000;
/** An ask not answered by then is given up: a server can take it and say nothing. */
const ASK_TIMEOUT_MS = 4_000;
/** So many asks in a row without an answer, and the server is said to be lost. */
const LOST_AFTER = 3;

/**
 * Asks until the server says it has started. An ask that fails or is not
 * answered in time is asked again: a server being restarted answers nothing for
 * a while. After a few in a row `lost` is told, once, so that nothing last
 * heard is shown as still true; any answer after that is told as usual.
 * Returns the stop.
 */
export function watchStarting({
	read,
	seen,
	lost,
	ready,
	everyMs = ASK_EVERY_MS,
	timeoutMs = ASK_TIMEOUT_MS,
}: {
	/** One ask. The signal aborts when it is given up. */
	read: (signal: AbortSignal) => Promise<StartingView | null>;
	seen: (view: StartingView) => void;
	lost: () => void;
	ready: () => void;
	everyMs?: number;
	timeoutMs?: number;
}): () => void {
	let stopped = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let asking: AbortController | undefined;
	let unanswered = 0;
	const answer = () => {
		const cut = new AbortController();
		asking = cut;
		const late = setTimeout(() => cut.abort(), timeoutMs);
		// Given up here too, whether or not the ask heeds its signal.
		const given = new Promise<never>((_, reject) => {
			cut.signal.addEventListener("abort", () => reject(cut.signal.reason), {
				once: true,
			});
		});
		return Promise.race([read(cut.signal), given]).finally(() =>
			clearTimeout(late),
		);
	};
	const ask = async () => {
		let view: StartingView | null | undefined;
		try {
			view = await answer();
			unanswered = 0;
		} catch {
			unanswered++;
		}
		if (stopped) return;
		if (view === null) return ready();
		if (view) seen(view);
		else if (unanswered === LOST_AFTER) lost();
		timer = setTimeout(() => void ask(), everyMs);
	};
	void ask();
	return () => {
		stopped = true;
		clearTimeout(timer);
		asking?.abort();
	};
}
