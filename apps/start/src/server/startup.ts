/**
 * What every door of the server answers while the engine is still booting.
 * Boot checks the projects one at a time and nothing of the engine exists
 * before the last one, so nothing here reads or does anything for a project:
 * it says that the start is still going, on what, and for how long.
 */

import { appRouter } from "@mfw/api";
import type { Principal } from "@mfw/daemon/auth/service";
import { BootProgress, type StartingView } from "@mfw/daemon/boot-progress";
import { PLAIN } from "@mfw/daemon/lead/plain-errors";
import { TRPCError } from "@trpc/server";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { jsonResponse } from "./auth-guard";

/**
 * How long after a start's beginning a question still waits for its end, as it
 * always did, before the start is said instead. A page is told soon. A call is
 * held longer, so that an ordinary restart refuses nobody; nothing runs early
 * for it, since what is held is only the answer.
 */
export const GRACE_MS = { page: 1_000, call: 5_000 };

const RETRY = { "Retry-After": "5" };

export interface Startup<T> {
	booted: Promise<T>;
	/** Whether the boot has not ended: a call that comes now waits for it, or is refused. */
	readonly pending: boolean;
	/**
	 * Where the start is, or null: it has ended, either way, or it has no
	 * project to check and is simply waited for.
	 */
	starting(asker?: keyof typeof GRACE_MS): Promise<StartingView | null>;
}

export function startUp<T>(
	run: (progress: BootProgress) => Promise<T>,
	graceMs: typeof GRACE_MS = GRACE_MS,
): Startup<T> {
	const progress = new BootProgress();
	const began = performance.now();
	let ended = false;
	const booted = run(progress);
	const end = () => {
		ended = true;
	};
	const settled = booted.then(end, end);
	return {
		booted,
		get pending() {
			return !ended;
		},
		async starting(asker = "call") {
			const left = began + graceMs[asker] - performance.now();
			if (!ended && left > 0) {
				let timer: ReturnType<typeof setTimeout> | undefined;
				await Promise.race([
					settled,
					new Promise<void>((resolve) => {
						timer = setTimeout(resolve, left);
					}),
				]);
				clearTimeout(timer);
			}
			return ended || progress.nothingToCheck ? null : progress.view();
		},
	};
}

/** What is under way, without a project's name: a token may not list them. */
function underWay({ stage, projects }: StartingView): string {
	if (stage === "preparing") return "reading this machine's own records";
	const count = projects.length;
	const at = projects.findIndex((p) => p.state === "checking");
	const project = projects[at];
	if (stage === "finishing" || !project)
		return `all ${count} projects have been looked at and what was in flight is being recovered`;
	const what = project.opening
		? "the board and records"
		: "the repository and large-file stores";
	return `${what} of project ${at + 1} of ${count}, for ${project.seconds} s`;
}

export const tokenStillStarting = (view: StartingView): string =>
	`mfw is still starting: ${underWay(view)} (${view.seconds} s since the start). This call did nothing; try again shortly.`;

/** The tRPC answer to any call made while starting, in the shape every client reads. */
export function stillStartingTrpc(
	req: Request,
	endpoint: string,
	principal: Principal,
	view: StartingView,
): Promise<Response> {
	const message =
		principal.kind === "token" ? tokenStillStarting(view) : PLAIN.stillStarting;
	return fetchRequestHandler({
		endpoint,
		router: appRouter,
		req,
		// Refused here, before any procedure: there is no engine to give one.
		createContext: (): never => {
			throw new TRPCError({ code: "SERVICE_UNAVAILABLE", message });
		},
		responseMeta: () => ({
			headers: new Headers({ ...RETRY, "Cache-Control": "no-store" }),
		}),
	});
}

/** The refusal of a route that serves a project's files. */
export const startingRefusal = (): Response =>
	jsonResponse(503, { error: "starting", message: PLAIN.stillStarting }, RETRY);

/** The answer to the starting screen's own question. */
export const startingAnswer = (view: StartingView | null): Response =>
	jsonResponse(200, { starting: view });
