import { resolve } from "node:path";
import { appRouter } from "@mfw/api";
import type { Principal } from "@mfw/daemon/auth/service";
import { boot } from "@mfw/daemon/boot";
import type { StartingView } from "@mfw/daemon/boot-progress";
import {
	BRAIN_SOCKET_ENDPOINT,
	type BrainTurnBinding,
	brainSocketFor,
} from "@mfw/daemon/brain-runtime/brain-socket";
import {
	mfwHome as configuredMfwHome,
	loadConfig,
	toBootProjects,
} from "@mfw/daemon/config";
import type { Orchestrator } from "@mfw/daemon/services";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { requireSession } from "./auth-guard";
import { type Startup, startingRefusal, startUp } from "./startup";

/**
 * The orchestrator singleton: constructed ONCE per server process, eagerly at
 * startup (see server/boot.ts), never per request.
 *
 * It lives on `globalThis` because the production bundle emits this file into
 * two chunks (one reached by the nitro startup plugin, one by the tRPC route
 * handler); a module-scoped `let` would give each its own instance and boot a
 * second orchestrator, duplicating supervisors, schedulers and audit events.
 */

const KEY = Symbol.for("mfw.orchestrator");

type Holder = { [KEY]?: Startup<Orchestrator> };

const holder = () => globalThis as unknown as Holder;

function brainPrincipal(binding: BrainTurnBinding): Principal {
	return { kind: "brain", id: `brain:${binding.runId}`, ...binding };
}

function startup(): Startup<Orchestrator> {
	holder()[KEY] ??= startUp(async (progress) => {
		const mfwHome = resolve(configuredMfwHome());
		const cfg = await loadConfig(mfwHome);
		// The brain's unix socket serves the same router; the socket checks the
		// per-turn token and only lets the brain's own procedures through.
		brainSocketFor(mfwHome).setHandler((req, binding) =>
			fetchRequestHandler({
				endpoint: BRAIN_SOCKET_ENDPOINT,
				router: appRouter,
				req,
				createContext: async () => ({
					orchestrator: await getOrchestrator(),
					// From the verified token, never from anything in the request.
					principal: brainPrincipal(binding),
				}),
				onError({ error, path }) {
					console.error(
						`[mfw] brain socket error on '${path}':`,
						error.message,
					);
				},
			}),
		);
		return boot({
			progress,
			mfwHome,
			projects: toBootProjects(cfg),
			supervisorIntervalMs: cfg.supervisorIntervalMs,
			schedulerIntervalMs: cfg.schedulerIntervalMs,
			// The master stop survives a restart.
			dispatchPaused: cfg.dispatchPaused,
			runpod: cfg.runpod,
		});
	});
	return holder()[KEY] as Startup<Orchestrator>;
}

/** Tests give the server a start of their own, so no engine boots. Returns what was there. */
export function setStartup(
	next: Startup<Orchestrator> | undefined,
): Startup<Orchestrator> | undefined {
	const was = holder()[KEY];
	holder()[KEY] = next;
	return was;
}

export function getOrchestrator(): Promise<Orchestrator> {
	return startup().booted;
}

/**
 * Where the start is, or null once the engine is there. Whoever would wait for
 * the engine asks this first: a start can take as long as the projects are large.
 */
export function startingNow(): Promise<StartingView | null> {
	return startup().starting("call");
}

/** Whether the engine is not there yet: a call that comes now is held for the start. */
export const startPending = (): boolean => startup().pending;

/**
 * For a raw route that has checked its caller: null once it may serve, else its
 * answer. A call that was held for the start is checked again, as a fresh one
 * would be, and one whose caller has gone is not carried out.
 */
export async function holdForStart(request: Request): Promise<Response | null> {
	const held = startPending();
	if (await startingNow()) return startingRefusal();
	if (!held) return null;
	return request.signal.aborted ? startingRefusal() : requireSession(request);
}

/** The same for a page, which never starts the engine (`MFW_SERVE_UI_ONLY`). */
export async function startingSeen(): Promise<StartingView | null> {
	return (await holder()[KEY]?.starting("page")) ?? null;
}

/** The booted orchestrator, if one exists yet (for shutdown hooks). */
export function bootedOrchestrator(): Promise<Orchestrator> | null {
	return holder()[KEY]?.booted ?? null;
}
