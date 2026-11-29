import { AsyncLocalStorage } from "node:async_hooks";
import type { ContentAuthor } from "../merge-approval.ts";
import type { Principal } from "./service.ts";

/**
 * WHO is acting. `actorOf` is the one place that answers it, from the
 * authenticated principal and nothing else: no input field, no default, no
 * string a caller types. Everything that grants the owner's authority takes an
 * `Actor` and asks `isOwner` / `requireOwner`, which accept only an object
 * `actorOf` made. So `{ kind: "owner" }` written anywhere else is nobody.
 *
 * Who the principals are (built by `auth/service.ts` and the API alone):
 * - `owner`: a signed-in session (password or passkey, session cookie plus the
 *   per-session request key; `apps/start/src/server/auth-guard.ts`).
 * - `internal`: an in-process caller of the router (`createCaller`). No
 *   request can produce it; it is the host's own code, and tests.
 * - `token`: a verified `Authorization: Bearer` API token, which is also how
 *   `mfw mcp` calls. Never the owner, whatever its scopes.
 * - `brain`: a lead turn's token on the brain socket. The lead.
 *
 * What mfw starts by itself (the scheduler, triggers, recovery) has no
 * principal and passes no actor: it gets none of the owner's authority.
 *
 * There is no command-line path to these actions: `mfw auth` edits the auth
 * store on this machine's disk, and no other `mfw` command calls the daemon.
 */

export interface OwnerActor {
	readonly kind: "owner";
}

export interface TokenActor {
	readonly kind: "token";
	/** `token:<tokenId>`, the id audit records attribute actions to. */
	readonly id: string;
	readonly name: string;
}

interface LeadActor {
	readonly kind: "lead";
}

export type Actor = OwnerActor | TokenActor | LeadActor;

const MINTED = Symbol.for("mfw.mintedActors");
const KEY = Symbol.for("mfw.tokenActor");
type Holder = {
	[MINTED]?: WeakSet<object>;
	[KEY]?: AsyncLocalStorage<TokenActor>;
};

/** On `globalThis`: the production bundle can emit this module more than once. */
function minted(): WeakSet<object> {
	const holder = globalThis as unknown as Holder;
	holder[MINTED] ??= new WeakSet();
	return holder[MINTED];
}

function mint(actor: Actor): Actor {
	const out: Actor = Object.freeze({ ...actor });
	minted().add(out);
	return out;
}

/** The actor behind an authenticated principal. */
export function actorOf(principal: Principal): Actor {
	switch (principal.kind) {
		case "owner":
		case "internal":
			return mint({ kind: "owner" });
		case "token":
			return mint({ kind: "token", id: principal.id, name: principal.name });
		case "brain":
			return mint({ kind: "lead" });
	}
}

/** Whether this is the owner, as `actorOf` said so. A look-alike is not. */
export function isOwner(actor: unknown): actor is OwnerActor {
	return (
		typeof actor === "object" &&
		actor !== null &&
		minted().has(actor) &&
		(actor as Actor).kind === "owner"
	);
}

/** Whose a change to a task or to the checks is: what the board and the merge
 *  queue record, from the actor and nothing a caller typed. */
export const contentAuthorOf = (actor: Actor): ContentAuthor =>
	isOwner(actor) ? "owner" : actor.kind === "token" ? "token" : "lead";

/** The action is the owner's alone, and this actor is not the owner. */
export class OwnerOnlyError extends Error {
	constructor() {
		super("only the owner may do this");
		this.name = "OwnerOnlyError";
	}
}

export function requireOwner(actor: Actor | undefined): OwnerActor {
	if (!isOwner(actor)) throw new OwnerOnlyError();
	return actor;
}

/**
 * The name a ledger or log writes beside a change. The owner is
 * `local-operator` there; in the resource ledger `owner` means a run's owner.
 */
export function actorLabel(actor: Actor): string {
	if (isOwner(actor)) return "local-operator";
	if (actor.kind === "token") return actor.id;
	throw new OwnerOnlyError();
}

/**
 * How a person's call is named on the board and in the event log. `human` is
 * the owner and nothing else; a token gets the same guards on what it may move
 * and is named for itself.
 */
export type PersonStatusActor = "human" | "token";

export function statusActorOf(actor: Actor): PersonStatusActor {
	if (isOwner(actor)) return "human";
	if (actor.kind === "token") return "token";
	// The lead acts through its own tools, never through these routes.
	throw new OwnerOnlyError();
}

/** Run `run` with the token behind the call at hand for records written deep in the daemon. */
function store(): AsyncLocalStorage<TokenActor> {
	const holder = globalThis as unknown as Holder;
	holder[KEY] ??= new AsyncLocalStorage<TokenActor>();
	return holder[KEY];
}

export function runAsTokenActor<T>(actor: TokenActor, run: () => T): T {
	return store().run(actor, run);
}

export function currentTokenActor(): TokenActor | undefined {
	return store().getStore();
}
