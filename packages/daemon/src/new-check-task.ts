import type { ProjectDbHandle } from "@mfw/db/client";
import { engineKv } from "@mfw/db/schema";
import { eq } from "drizzle-orm";
import { stableJson } from "./check-policy.ts";
import { planOf } from "./checks-baseline.ts";
import type { HeldCheck } from "./checks-on-main.ts";
import { revealHidden, SHOWN_WHOLE } from "./landing-checks.ts";
import { sliceCodePoints } from "./lead/quote-data.ts";
import { checkLines } from "./run-checks.ts";
import type { TaskService, TaskWithRefs } from "./task-service.ts";

/**
 * The task mfw files when the integration branch has never passed some checks
 * and no landed task is responsible.
 *
 * It is an ORDINARY task. It carries no requirement of its own, and once it is
 * filed mfw never touches it: it is not moved, closed, replaced, rewritten or
 * stopped, and nothing reads what it was filed for to gate, claim or start it.
 * Merging it requires what merging any task requires. Whether the checks pass
 * is told by the sweep, which runs them again.
 *
 * The bound: no second one while one is open, and a check is listed on one task
 * only, once, for as long as it stays required and has not passed.
 */

const TITLE = "Make the integration branch pass a new check";
const RECORD_KEY = "sweep_fix_task";
/** How the creation key of every card mfw files here starts. */
export const FILED_BY = "new-check:";

type RepairRecord = {
	/** The newest filed card's creation key, written before the card is. */
	key: string | null;
	id: string | null;
	/** False between writing the key and writing the card. */
	created: boolean;
	/** The digests of the checks written on that card. */
	listed: string[];
	/** Those written on any card so far, while still required and unpassed:
	 *  none of them is written on another. */
	asked: string[];
	/** How many keys were taken: each filing has its own. */
	filed: number;
};

type Db = ProjectDbHandle["db"];
type Cards = Pick<TaskService, "get" | "cardCreatedBy">;

const strings = (v: unknown): string[] =>
	Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

export async function readRepairRecord(db: Db): Promise<RepairRecord> {
	const [row] = await db
		.select()
		.from(engineKv)
		.where(eq(engineKv.key, RECORD_KEY));
	const v = row?.value as Partial<RepairRecord> | undefined;
	return {
		key: typeof v?.key === "string" ? v.key : null,
		id: typeof v?.id === "string" ? v.id : null,
		created: v?.created === true,
		listed: strings(v?.listed),
		asked: strings(v?.asked),
		filed: typeof v?.filed === "number" ? v.filed : 0,
	};
}

async function write(
	handle: ProjectDbHandle,
	record: RepairRecord,
): Promise<void> {
	if (stableJson(record) === stableJson(await readRepairRecord(handle.db)))
		return;
	await handle.withTx((tx) =>
		tx
			.insert(engineKv)
			.values({ key: RECORD_KEY, value: record, updatedAt: new Date() })
			.onConflictDoUpdate({
				target: engineKv.key,
				set: { value: record, updatedAt: new Date() },
			}),
	);
}

/** The card the record names, as it is now. */
const recorded = (tasks: Cards, record: RepairRecord) =>
	record.key === null ? null : tasks.cardCreatedBy(record.key, record.id);

/** A card that cannot be read may well be open: it counts as one. */
const isOpen = (card: TaskWithRefs | "unreadable" | null): boolean =>
	card === "unreadable" ||
	(card !== null && card.status !== "done" && card.status !== "archived");

/** Whether the work goes on without anybody doing anything first. */
async function underway(tasks: Cards, card: TaskWithRefs): Promise<boolean> {
	if (card.status === "in_progress" || card.status === "review") return true;
	if (card.status !== "ready") return false;
	for (const id of card.dependsOn)
		if ((await tasks.get(id))?.status !== "done") return false;
	return true;
}

/** One check as the card shows it: data, set apart as code, with every unseen
 *  character written out. The expected exit code is outside it. */
function shownCheck(entry: HeldCheck): string {
	const [line] = checkLines({ plan: planOf([entry.check]), prefix: null });
	if (!line) return "";
	// The check's words are read here and nowhere else: written out, then cut.
	const value = revealHidden(sliceCodePoints(line.value, SHOWN_WHOLE));
	const cut = Array.from(line.value).length - SHOWN_WHOLE;
	return [
		line.kind === "files"
			? "Files that must exist:"
			: `Run, must exit with code ${line.exit}:`,
		`    ${value.replaceAll("\n", "\n    ")}`,
		...(cut > 0
			? [
					`Cut here: ${cut} more characters. The whole check is in the project’s settings.`,
				]
			: []),
	].join("\n\n");
}

/** The card's text, written once. It tells of the moment it was filed. */
function repairText(branch: string, entries: readonly HeldCheck[]): string {
	const shared = entries.filter((e) => e.project);
	const own = entries.filter((e) => !e.project);
	return [
		`mfw filed this task. When it did, it had not seen the checks below pass on \`${branch}\`, and no landed task was responsible for them.`,
		"This is an ordinary task. It is held to the project’s checks and to any check put on this task itself, and to nothing else.",
		...(shared.length > 0
			? [
					"**The project’s checks.** Every merge runs the project’s checks, this task’s merge too, for as long as they are the project’s.",
					...shared.map(shownCheck),
				]
			: []),
		...(own.length > 0
			? [
					"**Checks of landed tasks.** Merging this task does not require these. mfw runs them on the branch again afterwards, and keeps telling the owner until it sees them pass or the owner takes them out.",
					...own.map(shownCheck),
				]
			: []),
		"Change the project so that they pass. Do not change or remove a check. If one already passes, or looks wrong, say so in your report.",
		"mfw puts a check that keeps failing on one task only, once, and keeps no more than one such task open.",
	].join("\n\n");
}

interface RepairDeps {
	handle: ProjectDbHandle;
	tasks: Pick<TaskService, "create" | "unmetChecks"> & Cards;
	integrationBranch: string;
}

/**
 * File a task for the checks that have none yet, if no task of mfw's is open.
 * Only a sweep that has just run the checks calls this, one at a time.
 * `filing`: self-repair is on.
 */
export async function fileRepairTask(
	deps: RepairDeps,
	filing: boolean,
): Promise<void> {
	const record = await readRepairRecord(deps.handle.db);
	const unmet = await deps.tasks.unmetChecks();
	// A check is forgotten only when it is seen to pass or nothing requires it:
	// never because it cannot be told just now.
	const awaited = new Set(unmet.kept.map((o) => o.id));
	const asked = record.asked.filter((id) => awaited.has(id));
	const card = recorded(deps.tasks, record);
	const next: RepairRecord = {
		...record,
		asked,
		created: record.created || card !== null,
		id: card && card !== "unreadable" ? card.id : record.id,
	};
	if (isOpen(card)) return write(deps.handle, next);
	// A key written with no card yet is a filing a crash cut short. It reached
	// no card, so nothing was asked by it: it is made again, under its key.
	const cutShort = record.created || card !== null ? null : record.key;
	const base: RepairRecord = cutShort
		? {
				...next,
				key: null,
				listed: [],
				asked: asked.filter((id) => !record.listed.includes(id)),
			}
		: next;
	const wanted = unmet.entries.filter((e) => !base.asked.includes(e.id));
	if (!filing || wanted.length === 0) return write(deps.handle, base);
	const key = cutShort ?? `${FILED_BY}${record.filed}`;
	const listed = wanted.map((e) => e.id).sort();
	const intent: RepairRecord = {
		key,
		id: null,
		created: false,
		listed,
		asked: [...new Set([...base.asked, ...listed])].sort(),
		filed: cutShort ? record.filed : record.filed + 1,
	};
	// Before the card: after a crash the same key finds the same card, so there
	// is never a second one.
	await write(deps.handle, intent);
	const task = await deps.tasks.create(
		{
			title: TITLE,
			type: "implementation",
			body: repairText(deps.integrationBranch, wanted),
			status: "ready",
			createdBy: key,
		},
		{ by: "unnamed" },
	);
	await write(deps.handle, { ...intent, id: task.id, created: true });
}

/**
 * What can be said of mfw's task for the checks failing now (`ids`). One is
 * open: filed for all of them (`open`, `waiting`) or not (`other`,
 * `other_waiting`), and under way or, as the `waiting` ones say, not. None is
 * open: it filed for all of them before and will not again (`spent`), or not
 * for all (`none`).
 */
export type RepairState =
	| "open"
	| "waiting"
	| "other"
	| "other_waiting"
	| "spent"
	| "none";

export async function repairState(
	db: Db,
	tasks: Cards,
	ids: readonly string[],
): Promise<RepairState> {
	const record = await readRepairRecord(db);
	const card = recorded(tasks, record);
	if (!isOpen(card))
		return ids.every((id) => record.asked.includes(id)) ? "spent" : "none";
	const all = ids.every((id) => record.listed.includes(id));
	if (card && card !== "unreadable" && (await underway(tasks, card)))
		return all ? "open" : "other";
	return all ? "waiting" : "other_waiting";
}

/**
 * mfw's open task, when none of the checks written on it is awaited any more:
 * each has been seen to pass or nothing requires it. It is only said.
 */
export async function idleRepairTask(
	db: Db,
	tasks: Cards,
	awaited: readonly string[],
): Promise<TaskWithRefs | null> {
	const record = await readRepairRecord(db);
	if (record.listed.length === 0) return null;
	if (record.listed.some((id) => awaited.includes(id))) return null;
	const card = recorded(tasks, record);
	return card && card !== "unreadable" && isOpen(card) ? card : null;
}
