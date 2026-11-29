import { createHash } from "node:crypto";
import type { ProjectDbHandle, ProjectDbTx } from "@mfw/db/client";
import { engineKv } from "@mfw/db/schema";
import { eq } from "drizzle-orm";
import { type Actor, requireOwner } from "./auth/actor.ts";
import { stableJson } from "./check-policy.ts";
import { checksOf } from "./checks-baseline.ts";
import { type CommandRun, runKey, shownCommand } from "./landing-checks.ts";
import { ChecksMovedError, type MergeQueue } from "./merge-queue.ts";
import type { TaskService } from "./task-service.ts";
import type { VerificationPlan } from "./tasks/types.ts";

/**
 * The commands the owner let the project's lead use again without asking, kept
 * in the project's database in the daemon's own folder: no card, agent or
 * repository content can write it.
 *
 * A record means ONLY that the lead may put that exact command, byte for byte
 * and expecting that exit code, on a task without asking: the same command
 * expected to end otherwise is another check. It is not an accepted check: it
 * adds nothing to what a project or a task requires, and nothing lands by
 * itself because of it. Only the rule for the lead's own calls reads it
 * (`decision-rights.ts`).
 *
 * It grows in two ways, both the owner's own answer to commands they were
 * shown whole: yes to a held call of the lead, and, once for a project that
 * had cards before this was kept, the list of the commands on those cards,
 * shown where they accept the project's checks. What a card says about who
 * wrote it is never read.
 */

const APPROVED_KEY = "lead_commands";
const OFFER_KEY = "lead_commands_offer";

/** Names a command to the withdrawing action. */
const commandId = (c: CommandRun): string =>
	createHash("sha256").update(runKey(c)).digest("hex").slice(0, 32);

/** The commands of a plan, exactly as written. */
const runsOf = (plan: VerificationPlan | null): CommandRun[] =>
	checksOf(plan).flatMap((c) =>
		"run" in c ? [{ run: c.run, exit: c.expect_exit }] : [],
	);

type LeadCommand = CommandRun & {
	at: number;
	/** On which of the owner's two answers. */
	via: "card" | "upgrade";
};

type Db = ProjectDbHandle["db"] | ProjectDbTx;

const valueAt = async (db: Db, key: string): Promise<unknown> => {
	const [row] = await db.select().from(engineKv).where(eq(engineKv.key, key));
	return row?.value;
};

const put = async (
	tx: ProjectDbTx,
	key: string,
	value: Record<string, unknown>,
): Promise<void> => {
	await tx
		.insert(engineKv)
		.values({ key, value, updatedAt: new Date() })
		.onConflictDoUpdate({
			target: engineKv.key,
			set: { value, updatedAt: new Date() },
		});
};

async function approvedIn(db: Db): Promise<LeadCommand[]> {
	const v = (await valueAt(db, APPROVED_KEY)) as
		| { approved?: unknown }
		| undefined;
	return Array.isArray(v?.approved)
		? (v.approved as LeadCommand[]).filter(
				(c) => typeof c?.run === "string" && Number.isInteger(c.exit),
			)
		: [];
}

/** What the lead may use without asking, each as a `runKey`. */
export async function approvedCommands(
	db: ProjectDbHandle["db"],
): Promise<ReadonlySet<string>> {
	return new Set((await approvedIn(db)).map(runKey));
}

/** Remember an answer of the owner, in the transaction that records it. */
export async function rememberCommands(
	tx: ProjectDbTx,
	commands: readonly CommandRun[],
	via: LeadCommand["via"],
	at: number,
): Promise<void> {
	const before = await approvedIn(tx);
	const have = new Set(before.map(runKey));
	// Only what was shown whole was approved.
	const added = [...new Map(commands.map((c) => [runKey(c), c]))].flatMap(
		([key, { run, exit }]) =>
			!have.has(key) && shownCommand(run).whole ? [{ run, exit, at, via }] : [],
	);
	if (added.length === 0) return;
	await put(tx, APPROVED_KEY, { approved: [...before, ...added] });
}

/** What the owner is shown of what they have approved, newest first. */
export async function listLeadCommands(db: ProjectDbHandle["db"]): Promise<
	{
		id: string;
		value: string;
		exit: number;
		at: number;
		via: LeadCommand["via"];
	}[]
> {
	return (await approvedIn(db))
		.map((c) => ({
			id: commandId(c),
			value: c.run,
			exit: c.exit,
			at: c.at,
			via: c.via,
		}))
		.reverse();
}

/** The owner takes one back: its next use asks again. Whether it was there. */
export function withdrawLeadCommand(
	handle: ProjectDbHandle,
	id: string,
): Promise<boolean> {
	return handle.withTx(async (tx) => {
		const before = await approvedIn(tx);
		const left = before.filter((c) => commandId(c) !== id);
		if (left.length === before.length) return false;
		await put(tx, APPROVED_KEY, { approved: left });
		return true;
	});
}

// ---------- what the cards of an upgraded project already run ----------

/** A command found on cards, and on which. */
type CardCommand = CommandRun & { tasks: string[] };

type Offer = { open: boolean; commands: CardCommand[] };

async function readOffer(db: Db): Promise<Offer | null> {
	const v = (await valueAt(db, OFFER_KEY)) as Partial<Offer> | undefined;
	return v && typeof v.open === "boolean" && Array.isArray(v.commands)
		? { open: v.open, commands: v.commands }
		: null;
}

/** The commands still waiting for the owner's one answer; empty when none. */
export async function offeredCommands(
	db: ProjectDbHandle["db"],
): Promise<CardCommand[]> {
	const offer = await readOffer(db);
	return offer?.open ? offer.commands : [];
}

/** Names exactly the list shown: the answer takes it back. */
const offerDigest = (commands: readonly CardCommand[]): string =>
	createHash("sha256")
		.update(stableJson(commands.map(runKey)))
		.digest("hex");

/**
 * Taken ONCE in a project database's life, at the first reading of its board.
 * A project whose checks the owner never accepted and that has cards is one
 * from before this was kept: every command on them is listed for the owner,
 * who accepts the project's checks once. Any other is told there is nothing,
 * so that no card arriving later is ever listed.
 */
export async function captureCardCommands(
	handle: ProjectDbHandle,
	found: {
		cards: readonly { id: string; verification: VerificationPlan | null }[];
		/** Whether the project's checks were ever accepted. */
		accepted: boolean;
		/** Its saved checks: listed with the project's, not again. */
		project: VerificationPlan | null;
	},
): Promise<void> {
	if (await readOffer(handle.db)) return;
	const shared = new Set(runsOf(found.project).map(runKey));
	const byKey = new Map<string, CommandRun & { on: Set<string> }>();
	if (!found.accepted)
		for (const card of found.cards)
			for (const command of runsOf(card.verification)) {
				const key = runKey(command);
				if (shared.has(key)) continue;
				const entry = byKey.get(key) ?? { ...command, on: new Set() };
				entry.on.add(card.id);
				byKey.set(key, entry);
			}
	const commands = [...byKey]
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([, { run, exit, on }]) => ({ run, exit, tasks: [...on].sort() }));
	const value: Offer = { open: commands.length > 0, commands };
	await handle.withTx(async (tx) => {
		if (!(await readOffer(tx))) await put(tx, OFFER_KEY, value);
	});
}

/** What the one project-checks answer is given on: the project's checks and,
 *  while it waits, the list of what the existing cards run. */
interface ProjectAcceptanceDeps {
	handle: ProjectDbHandle;
	mergeQueue: Pick<MergeQueue, "projectChecks" | "acceptProjectChecks">;
	tasks: Pick<TaskService, "titles">;
}

const MAX_CARDS_NAMED = 5;

export async function projectAcceptance(deps: ProjectAcceptanceDeps) {
	const view = await deps.mergeQueue.projectChecks();
	const offered = await offeredCommands(deps.handle.db);
	const titles = deps.tasks.titles(offered.flatMap((c) => c.tasks));
	const digest = offered.length === 0 ? null : offerDigest(offered);
	return {
		...view,
		// Names everything shown: accepting takes it back.
		hash:
			digest === null
				? view.hash
				: createHash("sha256").update(`${view.hash}\n${digest}`).digest("hex"),
		/** Names the listed commands: what a yes to them has to name. */
		commandsDigest: digest,
		cardCommands: offered.map((c) => {
			// A card deleted since is on no list; its command still is.
			const there = c.tasks.filter((id) => titles.has(id));
			return {
				...shownCommand(c.run),
				exit: c.exit,
				cards: there
					.slice(0, MAX_CARDS_NAMED)
					.map((id) => ({ id, title: titles.get(id) as string })),
				moreCards: Math.max(0, there.length - MAX_CARDS_NAMED),
			};
		}),
	};
}

/**
 * The owner's one answer about the project: its checks are accepted, and the
 * list of card commands is answered. `seen` names what they were shown.
 * `approved` names the list of commands their yes is to (`commandsDigest`), or
 * is null for no command. Nothing is taken to be approved that is not named.
 */
export async function acceptProject(
	deps: ProjectAcceptanceDeps,
	by: Actor,
	seen: string,
	approved: string | null,
): Promise<void> {
	requireOwner(by);
	const shown = await projectAcceptance(deps);
	if (
		seen !== shown.hash ||
		(approved !== null && approved !== shown.commandsDigest)
	)
		throw new ChecksMovedError();
	await deps.mergeQueue.acceptProjectChecks(
		by,
		(await deps.mergeQueue.projectChecks()).hash,
	);
	await closeCardCommands(deps.handle, approved, Date.now());
}

/**
 * The owner's one answer about the list, or its end without one. Of the list
 * `approved` names, the commands shown whole are theirs to let the lead use.
 */
export function closeCardCommands(
	handle: ProjectDbHandle,
	approved: string | null,
	at: number,
): Promise<void> {
	return handle.withTx(async (tx) => {
		const offer = await readOffer(tx);
		if (offer && !offer.open) return;
		if (offer && approved === offerDigest(offer.commands))
			await rememberCommands(tx, offer.commands, "upgrade", at);
		await put(tx, OFFER_KEY, { open: false, commands: [] });
	});
}
