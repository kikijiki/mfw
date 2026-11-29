import { createHash } from "node:crypto";
import {
	type CodexHolderKind,
	CodexLoginBusyError,
	type CodexWait,
	claimCodexLogin,
	codexHeld,
	codexTaskWait,
	readCodexHold,
	recoverCodexCheckout,
	releaseCodexClaim,
	reserveCodexLogin,
} from "./containment/codex-checkout.ts";
import {
	fleetLoginDir,
	launchUsesApiKey,
	readCodexLoginKind,
} from "./containment/fleet-config.ts";
import type { HostSlotLedger } from "./host-service.ts";
import { boundTo, type ProjectBinding } from "./project-binding.ts";
import type { LoginNow } from "./refusal-fix.ts";

/**
 * Codex concurrency: one run at a time per login while it is a
 * ChatGPT subscription (several app-servers on one ChatGPT login race the
 * token refresh and trip the account). An API key lifts the limit.
 *
 * What enforces it for every consumer is the login itself: one file, lent to
 * one holder at a time (`containment/codex-checkout.ts`). This module orders
 * the work around that. Tasks also queue on a machine-wide host slot,
 * `codex.<home>.slots`, in the same FIFO ledger as every other host capacity,
 * and any run waits, with the reason shown, while someone else has the login.
 *
 * The kind of login is what `mfw agents login codex` saw on the login it had
 * just made. The host runs no CLI on the login files afterwards: runs write
 * them. Anything that is not a clear API key keeps the limit at 1: unknown
 * (a moved or hand-made login) fails safe.
 */

export type CodexAuthMode = "chatgpt" | "api-key" | "none" | "unknown";

/** What one `codex login status` call gave. */
export interface CodexLoginOutput {
	exitCode: number | null;
	stdout: string;
	stderr: string;
}

/**
 * Interpret `codex login status`. It prints "Logged in using ChatGPT" or
 * "Logged in using an API key - <masked>", and "Not logged in" with a
 * non-zero exit. Both streams are read (the CLI writes status to either).
 */
export function parseCodexLoginStatus(out: CodexLoginOutput): CodexAuthMode {
	const text = `${out.stdout}\n${out.stderr}`.toLowerCase();
	if (/\bnot logged in\b/.test(text)) return "none";
	if (/logged in using (?:an )?api[ -]?key/.test(text)) return "api-key";
	if (/logged in using chatgpt/.test(text)) return "chatgpt";
	return "unknown";
}

/** Slots one login allows at once; null = unbounded. */
export function codexConcurrencyLimit(mode: CodexAuthMode): number | null {
	return mode === "api-key" ? null : 1;
}

/**
 * Whether the grants a run is given put an API key for Codex in its
 * environment, so that it is given no stored login. Decided from the grant
 * records: the variable's name, never a value. Only a grant that is this
 * binding's counts (`boundTo`): no other is ever given to its runs.
 */
export function grantsCarryCodexKey(
	grants: readonly {
		id: string;
		projectId: string;
		root?: string;
		environment: string;
	}[],
	binding: ProjectBinding,
	grantIds: readonly string[],
): boolean {
	return launchUsesApiKey(
		"codex",
		grants
			.filter((g) => grantIds.includes(g.id) && boundTo(g, binding))
			.map((g) => g.environment),
	);
}

/**
 * The directory the Codex login lives in: the fleet login dir, never the host
 * user's own `~/.codex`.
 */
export function codexHomeOf(mfwHome: string): string {
	return fleetLoginDir(mfwHome, "codex");
}

/** Coordinator id of the slot guarding one login dir (a hash: never a path). */
export function codexSlotResourceId(codexHome: string): string {
	const id = createHash("sha256").update(codexHome).digest("hex").slice(0, 12);
	return `codex.${id}.slots`;
}

/** What the lane needs to know of a route. */
interface LaneRoute {
	type: string;
	endpoint: boolean;
	ownKey?: boolean;
}

export interface CodexLaneDeps {
	ledger: HostSlotLedger;
	mfwHome: string;
}

export class CodexLane {
	constructor(private readonly deps: CodexLaneDeps) {}

	authMode(): CodexAuthMode {
		return readCodexLoginKind(this.deps.mfwHome);
	}

	/**
	 * Why a run must wait for the login now, in host words, or null. A queued
	 * task also waits for a consumer that is waiting; the others wait only for
	 * who keeps it, and reserve the login so that the next task lets them go.
	 * A run on an endpoint, or with its own key (`ownKey`), takes no login.
	 * Asking is a look: a login a finished run still keeps is taken back first.
	 */
	waitReason(route: LaneRoute, who: "task" | "agent" | "brain"): string | null {
		if (!this.takesTurns(route)) return null;
		recoverCodexCheckout(this.deps.mfwHome);
		if (who === "task") return codexTaskWait(this.deps.mfwHome)?.says ?? null;
		const held = codexHeld(this.deps.mfwHome);
		if (!held) return null;
		reserveCodexLogin(this.deps.mfwHome, who);
		return held.says;
	}

	/** Who keeps the login now; null when nobody does. Changes nothing. */
	holder(): {
		what: CodexWait["holder"];
		runId: string | null;
		/** False: mfw cannot say what kind of login it is. */
		chatgpt: boolean;
	} | null {
		const held = codexHeld(this.deps.mfwHome);
		return held
			? {
					what: held.holder,
					runId: held.runId,
					chatgpt: this.authMode() === "chatgpt",
				}
			: null;
	}

	/**
	 * The login as it stands, for the note of a start refused over it. No run is
	 * named when one has only claimed it: that ends by itself.
	 */
	loginNow(): LoginNow {
		const held = codexHeld(this.deps.mfwHome);
		// A record that cannot be believed cannot be read for more either.
		const record =
			held && held.holder !== "record"
				? readCodexHold(this.deps.mfwHome)
				: null;
		return {
			says: held?.says ?? null,
			run:
				held?.runId && record && !record.claimed
					? {
							runId: held.runId,
							leftover: held.holder === "leftover",
							// As the wait says it: only a turn at ending them that
							// could not be recorded.
							unrecorded: record.survived && record.unrecorded,
						}
					: null,
		};
	}

	/**
	 * Take the login for a run that is about to start, so that nothing else can
	 * before its launcher does. Null when it is the run's now, or the run needs
	 * none; otherwise who has it, in host words, and the run must not start.
	 * `desk` is the claiming desk's binding, on every call that names a run id.
	 */
	claim(
		route: LaneRoute,
		runKind: string,
		runId: string,
		desk: string,
	): string | null {
		if (!this.takesTurns(route)) return null;
		const what =
			runKind === "task" || runKind === "repair" || runKind === "brain"
				? runKind
				: "agent";
		return this.take(what, runId, desk)?.says ?? null;
	}

	/** The same for a reviewer, with the holder's kind for what is shown. */
	claimReview(
		route: LaneRoute,
		runId: string,
		desk: string,
	): { holder: CodexWait["holder"]; words: string } | null {
		if (!this.takesTurns(route)) return null;
		const wait = this.take("reviewer", runId, desk);
		return wait ? { holder: wait.holder, words: wait.says } : null;
	}

	private take(
		what: CodexHolderKind,
		runId: string,
		desk: string,
	): CodexWait | null {
		try {
			claimCodexLogin(this.deps.mfwHome, { what, runId, desk });
			return null;
		} catch (err) {
			if (!(err instanceof CodexLoginBusyError)) throw err;
			// Tasks queue for it; anyone else goes before the next one of them.
			if (what !== "task" && what !== "repair") {
				reserveCodexLogin(this.deps.mfwHome, what);
			}
			return err.wait;
		}
	}

	/**
	 * A run that claimed the login and will not launch gives it back: only the
	 * claim `desk` made, whatever else goes by that run id.
	 */
	release(runId: string, desk: string): void {
		releaseCodexClaim(this.deps.mfwHome, runId, desk);
	}

	/** Whether a run on this route takes its turn for the stored login. */
	private takesTurns(route: LaneRoute): boolean {
		return (
			route.type === "codex-cli" &&
			!route.endpoint &&
			!route.ownKey &&
			codexConcurrencyLimit(this.authMode()) !== null
		);
	}

	/**
	 * The host requirement a local Codex run must hold, with its slot resource
	 * defined at the right capacity; null when the login allows parallelism.
	 */
	async requirement(): Promise<{
		scope: "host";
		id: string;
		amount: 1;
	} | null> {
		const mode = this.authMode();
		if (codexConcurrencyLimit(mode) === null) return null;
		const id = codexSlotResourceId(codexHomeOf(this.deps.mfwHome));
		const current = this.deps.ledger
			.readModel()
			.definitions.find((d) => d.id === id);
		if (current?.capacity !== 1n || !current.enabled || current.draining) {
			await this.deps.ledger.putDefinition(
				{
					id,
					accounting: "slot",
					provisioning: "static",
					capacity: 1n,
					enabled: true,
					draining: false,
					version: current?.version ?? 1n,
					metadata: { kind: "codex-home" },
				},
				{
					actor: "codex-lane",
					reason: `Codex login is ${mode}: one run at a time`,
				},
			);
		}
		return { scope: "host", id, amount: 1 };
	}
}
