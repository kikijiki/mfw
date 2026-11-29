/**
 * The Codex login is one file that exactly one holder has at a time
 * (docs/agent-config.md, "Codex").
 *
 * Codex saves `auth.json` by rename, which fails on a mounted file, and a
 * second copy would race the refresh token. So a run is **lent** the file: the
 * host renames it into the run's own config dir, the CLI rewrites it there as
 * it likes, and once no process of the run is left the host renames it back.
 * It is never read or copied.
 *
 * Because there is only one file, holding it is the lock. Every consumer of a
 * ChatGPT login takes it here, whatever the scheduler believes: task, repair,
 * plan, import, action and brain runs and the reviewer (all through the one
 * launch path), and `mfw agents login | migrate | refresh codex`. The host
 * slot in the scheduler's ledger (`codex-lane.ts`) only orders tasks.
 *
 * The record on disk is written before the file moves and removed after it is
 * back, so a daemon or launcher that dies anywhere in between is repaired by
 * the next one: {@link recoverCodexCheckout}.
 *
 * A process of a run that is over, still having the lent dir, keeps the login
 * where it is. mfw ends it (it is nobody's: its holder gave it up, or died and
 * let it be for {@link CODEX_LEFTOVER_GRACE_MS}), and while it cannot, whoever
 * waits is told that this is what keeps the login.
 *
 * A run takes the lane when it is allowed to start, not when its sandbox does:
 * it **claims** it, with nothing moved, and only the launcher of that very run
 * takes the claim over. So a run that found the login free cannot lose it on
 * the way to its launch.
 *
 * A run id is not enough to say whose a claim is: ids come out of project
 * databases, and a copied database carries the original's. So a claim a desk
 * makes states that desk, and no other desk renews it or gives it up.
 */

import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
	accessSync,
	constants,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import {
	addQuarantine,
	codexCheckoutDir,
	codexTurnRule,
	entryOrNull,
	fleetAreaDir,
	fleetLoginDir,
	fleetStateDir,
	lstatOrNull,
	readCodexLoginKind,
	readJson,
	resolvedPath,
	syncDir,
	writeState,
} from "./fleet-paths.ts";
import { moveLoginFile, removeSpentTree, reopenDir } from "./pinned-fs.ts";
import { processStartTime } from "./run-liveness.ts";

const LOGIN = "auth.json";
const MAX_LOGIN_BYTES = 64 * 1024;
/** How long a dead sandbox's processes may take to disappear. */
const GONE_WAIT_MS = 5_000;
const POLL_MS = 25;
/** How long after SIGKILL a process is given before it counts as surviving it. */
const END_WAIT_MS = 200;
/** How long what a dead holder left is given to go by itself before it is ended. */
export const CODEX_LEFTOVER_GRACE_MS = 30_000;
/** How long a waiting consumer keeps new tasks from taking the login. */
export const CODEX_RESERVATION_MS = 3 * 60_000;
/**
 * How long a claim waits for its run's launcher. It is renewed at each step of a
 * start, and a daemon restart does not end it, so that the run it was made for
 * still finds the login its own. A claim nothing takes over lapses by itself.
 */
export const CODEX_CLAIM_MS = 5 * 60_000;

/** What can hold the login, in the words the owner is shown. */
const HOLDER_WORDS = {
	task: "a task run",
	repair: "a repair run",
	brain: "a turn of the lead",
	reviewer: "a review",
	agent: "another agent run",
	login: "`mfw agents login codex`",
	migrate: "`mfw agents migrate codex`",
	refresh: "`mfw agents refresh codex`",
} as const;

export type CodexHolderKind = keyof typeof HOLDER_WORDS;

/**
 * What the filesystem says of a file without opening it. `ctimeMs`, the change
 * time, is the one no run can set: it moves when a file's content or metadata
 * is changed, whatever the modification time is put back to.
 */
interface Marks {
	ino: number;
	size: number;
	mtimeMs: number;
	ctimeMs: number;
}

const marksOf = (st: Marks): Marks => ({
	ino: st.ino,
	size: st.size,
	mtimeMs: st.mtimeMs,
	ctimeMs: st.ctimeMs,
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const MarksSchema = z.strictObject({
	ino: z.number(),
	size: z.number(),
	mtimeMs: z.number(),
	/** The first record format had no change time. */
	ctimeMs: z.number().optional(),
});

/**
 * The record, exactly as mfw writes it. What it names is signalled, moved and
 * deleted, so one that differs in anything is not believed at all.
 */
const RecordSchema = z.strictObject({
	version: z.literal(1),
	/** Also names where a bad entry is set aside. */
	id: z.string().regex(UUID),
	holder: z.strictObject({
		what: z.enum(
			Object.keys(HOLDER_WORDS) as [CodexHolderKind, ...CodexHolderKind[]],
		),
		runId: z.string().nullable(),
		/** The process that moves the file: the run's launcher, or the CLI. */
		pid: z.number().int().positive(),
		start: z.string(),
		bootId: z.string(),
	}),
	/** The config dir the file is lent to; null while it has not moved. */
	root: z.string().nullable(),
	/** The file as it lay once lent, for the hint that it changed. */
	lent: MarksSchema.nullable(),
	/** Set while the lane is only claimed for a run that has yet to launch. */
	claim: z
		.strictObject({
			until: z.number(),
			/**
			 * The desk that made it (its project binding). Absent when the process
			 * about to launch made the claim itself, or an earlier mfw did.
			 */
			desk: z.string().optional(),
		})
		.optional(),
	/**
	 * The holder is done with it, and only processes of its run keep it away.
	 * The holder itself may live on: the daemon is one, for a review.
	 */
	released: z.literal(true).optional(),
	/** When processes were first seen keeping a login its holder is done with. */
	leftSince: z.number().optional(),
	/** mfw's turn to end them came, and some still had the lent dir. */
	survived: z.literal(true).optional(),
	/** With `survived`: that turn sent none, for it could not record one. */
	unrecorded: z.literal(true).optional(),
	/** Taking it back failed, so whoever asks what stops the lane tries again. */
	stopped: z.literal(true).optional(),
	since: z.string(),
});

type CheckoutRecord = z.infer<typeof RecordSchema>;

/**
 * One call's view of the lane: the mfw home, and the folder of the host's
 * records in it, each in the one form the lane works in (`resolvedPath`: every
 * link that stands there now followed). Every function mfw calls takes this
 * view once, as it begins, and only it goes further in: what is compared, built
 * and acted on is spelled one way, whoever spelled the home however, and
 * whether a folder on the way is a link the owner made earlier or a plain one.
 * A link that comes to stand on the way after that is a swap, and is refused.
 */
interface Lane {
	readonly home: string;
	/** `agents-state/fleet`: the record, the lock and the rest beside it. */
	readonly state: string;
}

function openLane(mfwHome: string): Lane {
	const home = resolvedPath(mfwHome);
	return { home, state: resolvedPath(fleetStateDir(home)) };
}

/**
 * The lent dir `written` names, as this home spells it, or null when it is not
 * of the shape lending writes: `<this home>/agents/codex/checkout/<uuid>/root`,
 * written plainly and whole, where `<this home>` may be any spelling that leads
 * here (an earlier mfw wrote it as its launcher had it). Of what it says only
 * the uuid is used. Whether a link stands below the home is not looked at.
 */
function spelledHere(home: string, written: string): string | null {
	const id = basename(dirname(written));
	const below = `/agents/codex/checkout/${id}/root`;
	if (
		!UUID.test(id) ||
		!isAbsolute(written) ||
		resolve(written) !== written ||
		!written.endsWith(below) ||
		resolvedPath(written.slice(0, -below.length) || "/") !== home
	) {
		return null;
	}
	return join(codexCheckoutDir(home), id, "root");
}

/**
 * The lent dir a record may be believed for: of that shape, and with no link
 * anywhere below the home.
 */
function lentDirOf(home: string, written: string): string | null {
	const own = spelledHere(home, written);
	return own !== null && resolvedPath(own) === own ? own : null;
}

export const CODEX_RECORD_SAYS =
	"mfw cannot read its record of who has it, so it ends, moves and removes nothing";

const CODEX_LINK_SAYS =
	"a link stands on the way to a folder of it, so mfw moves and removes nothing past it";
const CODEX_FILES_SAYS =
	"something stops mfw from working with its own files for it";

/** What can keep the lane from being worked until the owner acts. */
export type CodexBlockCause = "record" | "link" | "files";

const BLOCKED_SAYS: Record<CodexBlockCause, string> = {
	record: CODEX_RECORD_SAYS,
	link: CODEX_LINK_SAYS,
	files: CODEX_FILES_SAYS,
};

/** Whether a wait's words are for what only the owner ends. */
export const codexLaneBlocked = (says: string | undefined): boolean =>
	Object.values(BLOCKED_SAYS).some((blocked) => blocked === says);

/**
 * The lane cannot be worked, and nothing but the owner ends that. Every state
 * in which it refuses for such a reason is one of these, so that each has the
 * same note, the same failing status and a fix of its own.
 */
class CodexBlockedError extends Error {
	readonly says: string;
	constructor(
		readonly why: CodexBlockCause,
		readonly fix: string,
		/** The place that is wrong, for how long it has been. */
		readonly where: string,
	) {
		super(
			`the codex login cannot be given out: ${BLOCKED_SAYS[why]}. Fix: ${fix}`,
		);
		this.name = "CodexBlockedError";
		this.says = BLOCKED_SAYS[why];
	}
}

/**
 * The lane's record is there and cannot be believed: where the login is, and
 * which processes are whose, is not known.
 */
function recordError(lane: Lane): CodexBlockedError {
	// Both were free of links as this call began. One there now is what is wrong:
	// what lies past it is not this lane's record, and deleting "the record"
	// would go through it into another folder.
	const come = linkOnTheWay(lane.home) ?? linkOnTheWay(lane.state);
	if (come) return linkError(come);
	const record = recordFile(lane);
	const login = fleetLoginDir(lane.home, "codex");
	return new CodexBlockedError(
		"record",
		`stop every Codex agent on this machine and delete ${record}. If there is no auth.json in ${login} then, sign in again: \`mfw agents login codex\`. (A run's copy may still be under ${codexCheckoutDir(lane.home)}.)`,
		record,
	);
}

/** The first name on the way to `path` that is a link, if one is. */
function linkOnTheWay(path: string): string | null {
	let at = "/";
	for (const name of path.split("/").filter(Boolean)) {
		at = join(at, name);
		if (lstatOrNull(at)?.isSymbolicLink()) return at;
	}
	return null;
}

function linkError(link: string): CodexBlockedError {
	return new CodexBlockedError(
		"link",
		`stop every Codex agent on this machine, then put a real folder where the link ${link} is, holding what it leads to if that is yours; mfw goes on by itself at its next look`,
		link,
	);
}

/** The name of a record half written says nothing to the owner: its folder does. */
const HALF_WRITTEN = /\.\d+\.[a-z0-9]+$/;

/** A refusal of the file system or of the lock database, as they report one. */
type Refused = NodeJS.ErrnoException & {
	/** Set when it is the lane's own lock database that refused. */
	lockFile?: string;
};

/**
 * What the owner can do about a refusal that is not the record's: it names what
 * refused, and never has them remove a record or sign in again, for the record
 * is sound and the login may be out on loan.
 */
function filesFix(code: string, where: string, theLock: boolean): string {
	if (code.startsWith("SQLITE_BUSY"))
		return `another process has had mfw's codex lock ${where} for longer than mfw waits for it (${code}): try again. If it stays so, stop mfw and every Codex agent on this machine, and end whatever still has that file open`;
	if (code === "ENOSPC" || code === "EDQUOT" || code === "SQLITE_FULL")
		return `free space on the disk that holds ${where} (${code}); mfw goes on by itself at its next look`;
	if (theLock)
		return `stop mfw and every Codex agent on this machine, then move ${where} out of the way (${code}). It is only mfw's lock and holds nothing, and mfw makes a new one`;
	return `put right what stops mfw at ${where} (${code}: see that it is there, the owner and permissions of it and of the folders above it, and what stands in their place); mfw goes on by itself at its next look`;
}

function filesError(lane: Lane, err: Refused, code: string): CodexBlockedError {
	const { path, lockFile } = err;
	// A name inside an open directory says nothing to the owner.
	const named =
		path && !path.startsWith("/proc/")
			? path
			: join(fleetAreaDir(lane.home), "codex");
	const where = lockFile ?? (HALF_WRITTEN.test(named) ? dirname(named) : named);
	return new CodexBlockedError(
		"files",
		filesFix(code, where, lockFile !== undefined),
		where,
	);
}

/**
 * `err` as what keeps the lane, or null for a failure that is none of that. A
 * file system or lock database that refuses is one: it will refuse again.
 */
function blockedBy(lane: Lane, err: unknown): CodexBlockedError | null {
	if (err instanceof CodexBlockedError) return err;
	const e = err as Refused;
	if (typeof e?.code !== "string" || !/^(E[A-Z0-9]+|SQLITE_\w+)$/.test(e.code))
		return null;
	return filesError(lane, e, e.code);
}

/** Whether a failure is only that another has the lock right now. */
const isBusy = (err: unknown): boolean =>
	String((err as Refused)?.code).startsWith("SQLITE_BUSY");

/**
 * The folder of the records is one mfw can work in, or can still be made.
 * Throws the file system's own refusal when not.
 */
function usableStateDir(lane: Lane): void {
	let at = lane.state;
	for (;;) {
		try {
			if (!statSync(at).isDirectory()) {
				throw Object.assign(new Error(`${at} is not a directory`), {
					code: "ENOTDIR",
					path: at,
				});
			}
			break;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
			// A home that is not made yet has nothing to say.
			if (at === lane.home || at === dirname(at)) return;
			at = dirname(at);
		}
	}
	accessSync(at, constants.R_OK | constants.W_OK | constants.X_OK);
}

/**
 * Whether there is anything a loan would move. Where there is no codex login and
 * no loan there is not; and a login that is an API key is never lent.
 */
function aLoanCanMove(lane: Lane): boolean {
	const stored = join(fleetLoginDir(lane.home, "codex"), LOGIN);
	if (!lstatOrNull(stored) && !lstatOrNull(recordFile(lane))) return false;
	return readCodexLoginKind(lane.home) !== "api-key";
}

/** No link on the way to the folders a loan moves the login through. */
function loanFoldersPlain(lane: Lane): void {
	if (!aLoanCanMove(lane)) return;
	unswapped(fleetLoginDir(lane.home, "codex"));
	unswapped(codexCheckoutDir(lane.home));
}

/**
 * `root`, checked again where it is about to be acted on: no process is looked
 * for, and no file moved or deleted, under a path of any other shape, or one a
 * link has come to stand in since it was read.
 */
function lentRoot(lane: Lane, root: string): string {
	if (lentDirOf(lane.home, root) === root) return root;
	const link = spelledHere(lane.home, root) === root && linkOnTheWay(root);
	throw link ? linkError(link) : recordError(lane);
}

/**
 * `path`, a place of this view of the lane that is about to be worked in, moved
 * into, out of or deleted: refused if a link stands anywhere on the way to it
 * right now.
 */
function unswapped(path: string): string {
	if (resolvedPath(path) !== path) {
		throw linkError(linkOnTheWay(path) ?? path);
	}
	return path;
}

function deleteLentDir(lane: Lane, root: string): void {
	removeSpentTree(dirname(lentRoot(lane, root)));
}

/** Delete a lent config dir, and the folder lending made around it. */
export function removeLentDir(mfwHome: string, root: string): void {
	const lane = openLane(mfwHome);
	deleteLentDir(lane, lentDirOf(lane.home, root) ?? root);
}

export interface CodexTicket {
	id: string;
}

const KillSchema = z.strictObject({
	/** When these processes were first signalled, and when they last were. */
	at: z.string(),
	last: z.string(),
	times: z.number().int().positive(),
	pids: z.array(z.number().int().positive()),
	/** Whose run they were left over from, in host words. */
	from: z.string(),
	runId: z.string().nullable(),
	/** The ones that still had the login's folder after the last signal. */
	survived: z.array(z.number().int().positive()),
});

export type CodexKill = z.infer<typeof KillSchema>;

/** How many entries the record of kills keeps. */
const KILLS_KEPT = 50;

const killsFile = (lane: Lane) => join(lane.state, "codex.kills.json");

function readKills(lane: Lane): CodexKill[] {
	const parsed = z.array(KillSchema).safeParse(readJson(killsFile(lane)));
	return parsed.success ? parsed.data : [];
}

/**
 * What mfw has signalled for this login, newest first. It is only ever shown:
 * nothing acts on a pid read from it.
 */
export const codexKills = (mfwHome: string): CodexKill[] =>
	readKills(openLane(mfwHome));

/** "processes 4, 7, left over from a review (run X)": one entry, in words. */
const codexKillWords = (kill: CodexKill): string =>
	`${listed(kill.pids)}, left over from ${kill.from}${kill.runId ? ` (run ${kill.runId})` : ""}`;

/** The same, as the owner is told it: what mfw did, when, and what stayed. */
export const codexKillReport = (kill: CodexKill): string =>
	`${kill.survived.length > 0 ? "mfw tried to end" : "mfw ended"} ${codexKillWords(kill)}, at ${kill.last}${kill.times > 1 ? ` (tried ${kill.times} times since ${kill.at})` : ""}${kill.survived.length > 0 ? `; ${listed(kill.survived)} did not end` : ""}`;

const recordFile = (lane: Lane) => join(lane.state, "codex.checkout.json");
const reservationFile = (lane: Lane) => join(lane.state, "codex.waiting.json");
const noticeFile = (lane: Lane) => join(lane.state, "codex.notice.json");

function bootId(): string {
	try {
		return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
	} catch {
		return "unknown";
	}
}

const lockFile = (lane: Lane) => join(lane.state, "codex.lane.db");

/** How long a change waits for the one before it. */
const LOCK_WAIT_MS = 20_000;

/** The lane's lock, taken. What refuses it is marked as the lock's refusal. */
function takeLock(path: string, waitMs: number): Database {
	let db: Database | undefined;
	try {
		db = new Database(path, { create: true });
		db.run(`PRAGMA busy_timeout = ${waitMs}`);
		db.run("BEGIN EXCLUSIVE");
		return db;
	} catch (err) {
		db?.close();
		throw Object.assign(err as Error, { lockFile: path });
	}
}

/**
 * Whether the lock can be taken now, without waiting: false while another has
 * it, which is no fault. Throws what is wrong with it otherwise.
 */
function lockCanBeTaken(lane: Lane): boolean {
	const path = lockFile(lane);
	// Not there yet: the first change makes it.
	if (!lstatOrNull(path)) return true;
	try {
		const db = takeLock(path, 0);
		try {
			db.run("COMMIT");
		} finally {
			db.close();
		}
		return true;
	} catch (err) {
		if (isBusy(err)) return false;
		throw err;
	}
}

/**
 * One change to the lane at a time, across processes. The lock is the kernel's
 * (SQLite's), so a process that dies gives it up with nothing to clean.
 */
function exclusively<T>(lane: Lane, change: () => T): T {
	// A home, or a folder of records, that has become a way to somewhere else
	// since this call began is not worked on at all.
	unswapped(lane.home);
	unswapped(lane.state);
	const path = lockFile(lane);
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const db = takeLock(path, LOCK_WAIT_MS);
	try {
		let out: T;
		try {
			out = change();
		} catch (err) {
			// What stopped the change is the failure to tell of: a lock whose
			// folder has moved cannot be committed either.
			try {
				db.run("COMMIT");
			} catch {
				// Closing it lets the lock go.
			}
			throw err;
		}
		db.run("COMMIT");
		return out;
	} finally {
		db.close();
	}
}

/** The record, null when the lane is free; throws when it cannot be believed. */
function readRecord(lane: Lane): CheckoutRecord | null {
	const path = recordFile(lane);
	if (!lstatOrNull(path)) return null;
	const parsed = RecordSchema.safeParse(readJson(path));
	if (!parsed.success) throw recordError(lane);
	const written = parsed.data.root;
	if (written === null) return parsed.data;
	const root = spelledHere(lane.home, written);
	if (root === null) throw recordError(lane);
	// From here on the lent dir is spelled as this home spells it.
	return { ...parsed.data, root: lentRoot(lane, root) };
}

/** `look`, or `blocked` when the lane cannot be worked. */
function unless<T, U>(
	lane: Lane,
	look: () => T,
	blocked: (e: CodexBlockedError) => U,
): T | U {
	try {
		return look();
	} catch (err) {
		const found = blockedBy(lane, err);
		if (found) return blocked(found);
		throw err;
	}
}

/**
 * Throws what keeps the lane, if something does. It changes nothing, but for a
 * take-back that failed before: that is tried again, so that what is said is
 * what is so now, and what was put right is over at the first look.
 */
function lookAtLane(lane: Lane): void {
	usableStateDir(lane);
	loanFoldersPlain(lane);
	const r = readRecord(lane);
	// The lock is every claim's first step, and only taking it shows that it can
	// be taken. While another has it a change is under way: nothing is said of
	// that, and nothing is tried beside it.
	if ((r || aLoanCanMove(lane)) && !lockCanBeTaken(lane)) return;
	if (r?.stopped && !holderAlive(r)) {
		try {
			exclusively(lane, () => recover(lane));
		} catch (err) {
			if (!isBusy(err)) throw err;
		}
	}
}

/** What looking at the lane finds stops it now, or null. */
function whatStands(mfwHome: string): CodexBlockedError | null {
	const lane = openLane(mfwHome);
	return unless(
		lane,
		() => {
			lookAtLane(lane);
			return null;
		},
		(e) => e,
	);
}

/**
 * A take of the login that failed for a reason looking at the lane does not
 * find: a lock held too long, a disk with no room. No note and no failing status
 * would stand behind a wait, so it is no wait but a failure, which whoever asked
 * counts as one.
 */
export class CodexLaneError extends Error {
	readonly fix: string;
	constructor(blocked: CodexBlockedError) {
		super(
			`mfw could not take the codex login: ${blocked.says}. Fix: ${blocked.fix}`,
		);
		this.name = "CodexLaneError";
		this.fix = blocked.fix;
	}
}

/**
 * Run a take of the login. A refusal is a wait only where looking at the lane
 * now finds what stops it, so that whoever is told to wait has the desk's note
 * and the failing status to go by.
 */
function taking<T>(mfwHome: string, lane: Lane, take: () => T): T {
	try {
		return take();
	} catch (err) {
		const blocked = blockedBy(lane, err);
		if (!blocked) throw err;
		const stands = whatStands(mfwHome);
		if (stands) throw codexRecordBusy(stands);
		throw new CodexLaneError(blocked);
	}
}

/** Since when `place`, or what is left of the way to it, has been as it is. */
function changedAt(place: string): number {
	for (let at = place; at !== dirname(at); at = dirname(at)) {
		const st = lstatOrNull(at);
		if (st) return st.mtimeMs;
	}
	return Date.now();
}

/** Why the lane cannot be worked, with the owner's fix; null when it can. */
export function codexRecordProblem(mfwHome: string): {
	why: CodexBlockCause;
	says: string;
	fix: string;
	since: number;
} | null {
	const found = whatStands(mfwHome);
	return (
		found && {
			why: found.why,
			says: found.says,
			fix: found.fix,
			since: changedAt(found.where),
		}
	);
}

const blockedWait = (blocked: { says: string; fix: string }): CodexWait => ({
	holder: "record",
	says: blocked.says,
	runId: null,
	pids: [],
	fix: blocked.fix,
});

const processAlive = (r: CheckoutRecord): boolean =>
	r.holder.bootId === bootId() &&
	processStartTime(r.holder.pid) === r.holder.start;

/**
 * Loans this process tried to give back and could not finish. It is done with
 * them even where it could not write that into the record.
 */
const givenUp = new Set<string>();

/**
 * A claim stands for its time, whoever made it; a loan, while its holder lives
 * and has not given it up.
 */
const holderAlive = (r: CheckoutRecord): boolean =>
	r.claim
		? Date.now() < r.claim.until
		: !r.released && !givenUp.has(r.id) && processAlive(r);

/**
 * The processes that still have the lent dir mounted: the sandbox's, and
 * nothing else's. A process gives up its files before its mounts, so once none
 * is listed nothing can write the login through an open descriptor either.
 */
function processesMounting(lane: Lane, root: string): number[] {
	const marker = lentMarker(lane, root);
	const found: number[] = [];
	for (const name of readdirSync("/proc")) {
		if (!/^[0-9]+$/.test(name)) continue;
		if (mountsLent(Number(name), marker)) found.push(Number(name));
	}
	return found;
}

/** How a mount of this very loan's lent dir ends, in any mount namespace. */
function lentMarker(lane: Lane, root: string): string {
	const checked = lentRoot(lane, root);
	// Put together from the uuid, never cut out of a path.
	return `/codex/checkout/${basename(dirname(checked))}/root`;
}

function mountsLent(pid: number, marker: string): boolean {
	let mounts: string;
	try {
		mounts = readFileSync(`/proc/${pid}/mountinfo`, "utf8");
	} catch {
		// Gone, a zombie, or another user's: none of them is this sandbox.
		return false;
	}
	return mounts.split("\n").some((l) => l.split(" ")[3]?.endsWith(marker));
}

interface CodexHold {
	what: CodexHolderKind;
	/** "a review", "a task run": host words, safe to show. */
	words: string;
	runId: string | null;
	since: string;
	/** True: claimed for a run that has yet to launch; the file has not moved. */
	claimed: boolean;
	/** False: its holder died (or the claim lapsed) and nothing has tidied it. */
	alive: boolean;
	/**
	 * Processes of a run that is over which still have the lent dir, and so keep
	 * the login from everyone. Empty while the holder lives.
	 */
	leftover: number[];
	/** True: mfw's turn to end them came and they stayed. */
	survived: boolean;
	/** With `survived`: mfw signals nothing now; it cannot record that it would. */
	unrecorded: boolean;
	/** When they were first seen; null while there are none on record. */
	leftSince: number | null;
	/** A claim whose process is gone: when it lapses. Null otherwise. */
	unusedUntil: number | null;
}

/** Who has the Codex login now, from the record alone. Changes nothing. */
export function readCodexHold(mfwHome: string): CodexHold | null {
	const lane = openLane(mfwHome);
	const r = readRecord(lane);
	if (!r) return null;
	const alive = holderAlive(r);
	return {
		what: r.holder.what,
		words: HOLDER_WORDS[r.holder.what],
		runId: r.holder.runId,
		since: r.since,
		claimed: r.claim !== undefined,
		alive,
		leftover: !alive && r.root ? processesMounting(lane, r.root) : [],
		survived: r.survived === true,
		unrecorded: r.unrecorded === true,
		leftSince: r.leftSince ?? null,
		unusedUntil: unusedClaim(r),
	};
}

/** A claim its maker can no longer use: nothing runs behind it. */
const unusedClaim = (r: CheckoutRecord): number | null =>
	r.claim && !processAlive(r) ? r.claim.until : null;

/** Why the login cannot be had now, in host words, and what that waits on. */
export interface CodexWait {
	/**
	 * Who has it or goes first. `leftover`: processes of a run that is over.
	 * `record`: nobody can be named, because mfw cannot work the lane at all.
	 */
	holder: CodexHolderKind | "leftover" | "record";
	/** A whole clause: "a review has it". */
	says: string;
	runId: string | null;
	/** `leftover` only: the processes. */
	pids: number[];
	/** The owner's way out, where the usual one for such a wait would be wrong. */
	fix?: string;
}

const listed = (pids: readonly number[]) =>
	`${pids.length === 1 ? "process" : "processes"} ${pids.join(", ")}`;

/** True while it is so, whatever mfw did before: no claim about the past. */
const CANNOT_RECORD =
	"mfw signals nothing now: it cannot write its record of what it ends";

/** What a hold keeps others from, or null when nothing does any more. */
function waitOf(
	lane: Lane,
	hold: CodexHold,
	now: number = Date.now(),
): CodexWait | null {
	if (hold.alive) {
		const left =
			hold.unusedUntil === null
				? null
				: Math.max(1, Math.ceil((hold.unusedUntil - now) / 60_000));
		return {
			holder: hold.what,
			says:
				left === null
					? `${hold.words} has it`
					: `${hold.words} claimed it and has not started; if nothing starts it, the claim ends by itself within ${left} ${left === 1 ? "minute" : "minutes"}`,
			runId: hold.runId,
			pids: [],
		};
	}
	if (hold.leftover.length === 0) return null;
	const one = hold.leftover.length === 1;
	const stayed = !hold.survived
		? ""
		: hold.unrecorded
			? ` (${CANNOT_RECORD})`
			: ` (mfw could not end ${one ? "it" : "them"})`;
	return {
		holder: "leftover",
		says: `${listed(hold.leftover)} left over from ${hold.words} still ${one ? "has" : "have"} it${stayed}`,
		runId: hold.runId,
		pids: hold.leftover,
		// mfw is not trying: it waits for its own record to take what it writes.
		...(hold.survived && hold.unrecorded
			? { fix: letItRecord(lane, hold.leftover) }
			: {}),
	};
}

/** What keeps the login from others now, if anything does. */
export function codexHeld(
	mfwHome: string,
	now: number = Date.now(),
): CodexWait | null {
	const lane = openLane(mfwHome);
	return unless(
		lane,
		() => {
			const hold = readCodexHold(mfwHome);
			const wait = hold ? waitOf(lane, hold, now) : null;
			if (wait) return wait;
			lookAtLane(lane);
			return null;
		},
		(e) => blockedWait(e),
	);
}

const killByHand = (pids: readonly number[]) =>
	`end what is left on the machine mfw runs on (\`kill -9 ${pids.join(" ")}\`); a process that does not end needs you to restart the machine`;

const endThem = (pids: readonly number[]) =>
	`mfw keeps trying. If it stays, ${killByHand(pids)}`;

const letItRecord = (lane: Lane, pids: readonly number[]) =>
	`mfw signals nothing it cannot first record in ${killsFile(lane)}. Let mfw write that file (see its owner and permissions, and what stands in its place) and mfw goes on by itself, or ${killByHand(pids)}`;

/** How long processes may stay past mfw's turn to end them before the owner is told. */
export const CODEX_STUCK_NOTE_MS = 2 * 60_000;

/** Processes that stay and keep the login: the owner's to fix. */
export interface CodexStuck {
	pids: number[];
	/** Whose they are: "a review". */
	from: string;
	since: number;
	fix: string;
	/** True: mfw signals nothing now, for it cannot record that it would. */
	unrecorded: boolean;
}

export function codexStuck(
	mfwHome: string,
	now: number = Date.now(),
): CodexStuck | null {
	const hold = unless(
		openLane(mfwHome),
		() => readCodexHold(mfwHome),
		() => null,
	);
	if (!hold?.survived || hold.leftover.length === 0) return null;
	const since = hold.leftSince ?? now;
	return now - since >= CODEX_STUCK_NOTE_MS
		? {
				pids: hold.leftover,
				from: hold.words,
				since,
				fix: hold.unrecorded
					? letItRecord(openLane(mfwHome), hold.leftover)
					: endThem(hold.leftover),
				unrecorded: hold.unrecorded,
			}
		: null;
}

export class CodexLoginBusyError extends Error {
	readonly fix: string;
	readonly says: string;
	constructor(
		readonly wait: CodexWait,
		rule: { why: string; fix: string },
	) {
		super(
			wait.holder === "record"
				? `the Codex login cannot be given out: ${wait.says}`
				: `the Codex login is taken: ${wait.says} (${rule.why})`,
		);
		this.name = "CodexLoginBusyError";
		this.says = wait.says;
		this.fix =
			wait.fix ??
			(wait.holder === "leftover"
				? endThem(wait.pids)
				: `it is released when that ends; ${rule.fix}`);
	}
}

const busy = (lane: Lane, wait: CodexWait): CodexLoginBusyError =>
	new CodexLoginBusyError(wait, codexTurnRule(lane.home));

/** The refusal while the lane cannot be worked. */
export function codexRecordBusy(problem: {
	says: string;
	fix: string;
}): CodexLoginBusyError {
	return new CodexLoginBusyError(blockedWait(problem), { why: "", fix: "" });
}

/**
 * Keep new tasks from taking the login while another consumer waits for it, so
 * a queue of tasks cannot starve the lead or a review. It lapses by itself.
 */
export function reserveCodexLogin(
	mfwHome: string,
	what: CodexHolderKind,
	now: number = Date.now(),
): void {
	const lane = openLane(mfwHome);
	try {
		writeState(reservationFile(lane), {
			what,
			until: now + CODEX_RESERVATION_MS,
		});
	} catch (err) {
		// Nothing can be kept back where nothing can be written, and the
		// waiter's own claim says what stops it.
		if (!blockedBy(lane, err)) throw err;
	}
}

/**
 * Why a queued task should not start on the Codex login now, or null: someone
 * keeps it, or someone is waiting for it and goes first.
 */
export function codexTaskWait(
	mfwHome: string,
	now: number = Date.now(),
): CodexWait | null {
	return codexHeld(mfwHome, now) ?? reservedFor(openLane(mfwHome), now);
}

/** Who is waiting for the login and goes before the next task, if anyone. */
function reservedFor(lane: Lane, now: number): CodexWait | null {
	const r = readJson(reservationFile(lane)) as
		| { what?: CodexHolderKind; until?: unknown }
		| undefined;
	return r?.what &&
		Object.hasOwn(HOLDER_WORDS, r.what) &&
		typeof r.until === "number" &&
		r.until > now
		? {
				holder: r.what,
				// It has nothing yet: never said to have it.
				says: `${HOLDER_WORDS[r.what]} is waiting for it and goes before the next task`,
				runId: null,
				pids: [],
			}
		: null;
}

/** The last thing about the login the owner should look at, for status. */
export function readCodexNotice(
	mfwHome: string,
): { at: string; text: string } | null {
	const n = readJson(noticeFile(openLane(mfwHome))) as
		| { at?: unknown; text?: unknown }
		| undefined;
	return typeof n?.at === "string" && typeof n.text === "string"
		? { at: n.at, text: n.text }
		: null;
}

export function clearCodexNotice(mfwHome: string): void {
	const lane = openLane(mfwHome);
	unswapped(lane.state);
	rmSync(noticeFile(lane), { force: true });
}

function note(lane: Lane, text: string): string {
	writeState(noticeFile(lane), { at: new Date().toISOString(), text });
	return text;
}

/** Where a loan's bad entry is kept, once it is moved. */
const asidePath = (lane: Lane, r: CheckoutRecord): string => {
	if (!UUID.test(r.id)) throw recordError(lane);
	return join(fleetAreaDir(lane.home), "codex", "set-aside", r.id, LOGIN);
};

/** Move whatever is at the login's name out of the way, never following it. */
function setAside(lane: Lane, r: CheckoutRecord, root: string): void {
	const to = asidePath(lane, r);
	// Before anything is made there, and again right before the move.
	mkdirSync(dirname(unswapped(to)), { recursive: true, mode: 0o700 });
	const from = join(lentRoot(lane, root), LOGIN);
	// A directory that cannot be written cannot be moved elsewhere.
	reopenDir(from);
	renameSync(from, unswapped(to));
}

const byWhom = (r: CheckoutRecord) =>
	`${HOLDER_WORDS[r.holder.what]}${r.holder.runId ? ` (run ${r.holder.runId})` : ""}`;

/** How far a take-back got. */
interface Done {
	/** The login is where mfw keeps it. */
	back?: true;
	/** Where what the run left as the login was set aside. */
	aside?: string;
}

/**
 * Bring the login back from a holder whose processes are all gone, and free the
 * lane. The record goes last, so dying anywhere here is repaired by running it
 * again. A returned entry that is not a login is set aside, never followed,
 * and blocks new Codex agents. Returns the lines the owner should see.
 */
function reclaim(
	lane: Lane,
	r: CheckoutRecord,
	/** Told as it goes, for a caller whose take-back did not finish. */
	done: Done = {},
): string[] {
	const lines: string[] = [];
	const loginDir = fleetLoginDir(lane.home, "codex");
	if (r.root) {
		const root = lentRoot(lane, r.root);
		// The run owned this dir, and may have taken the owner's access away.
		reopenDir(root);
		const returned = entryOrNull(join(root, LOGIN));
		const stored = entryOrNull(join(loginDir, LOGIN));
		const block = (problem: string) => {
			const to = asidePath(lane, r);
			// On record first: dying between the two leaves a block, with the
			// entry where the next look finds it. Never a moved entry and no block.
			addQuarantine(lane.home, "codex", [
				{
					name: LOGIN,
					problem: `${problem}, as ${byWhom(r)} left it; mfw sets it aside at ${to}`,
				},
			]);
			setAside(lane, r, root);
			done.aside = to;
			lines.push(
				note(
					lane,
					`new codex agents are blocked: what ${byWhom(r)} left as auth.json ${problem}. It is set aside at ${to}. Look at it, run \`mfw agents clear codex\`, then \`mfw agents login codex\``,
				),
			);
		};
		if (!returned && stored) done.back = true;
		if (returned && stored) {
			block("is a second copy beside the stored login");
		} else if (returned) {
			try {
				// Sets mode 600, and refuses a link, a second name, another
				// user's file, a directory, an empty or an oversized one.
				moveLoginFile(
					lentRoot(lane, root),
					unswapped(loginDir),
					LOGIN,
					MAX_LOGIN_BYTES,
				);
				done.back = true;
				syncDir(loginDir);
				if ((returned.mode & 0o7777) !== 0o600) {
					lines.push(
						"codex: the login came back with other permissions; mfw set them to 600",
					);
				}
				// A hint only: a genuine refresh changes the same things, and
				// without reading the file nothing tells the two apart.
				const was = r.lent;
				const now = marksOf(returned);
				// Only the marks the record has: an older one kept fewer.
				if (
					was &&
					(Object.keys(was) as (keyof Marks)[]).some((k) => now[k] !== was[k])
				) {
					lines.push(
						note(
							lane,
							`a hint, not proof: the codex login file changed while ${byWhom(r)} had it. A token refresh by codex looks the same. mfw does not read the file, so it cannot tell whether it still holds your login. If you did not expect a change, sign in again: \`mfw agents login codex\``,
						),
					);
				}
			} catch (err) {
				if ((err as Error).name !== "UnsafeEntryError") throw err;
				block((err as unknown as { problem: string }).problem);
			}
		} else if (!stored) {
			lines.push(
				note(
					lane,
					`the codex login is gone after ${byWhom(r)}. Sign in again: \`mfw agents login codex\``,
				),
			);
		}
		// Only once nothing of the login is left in it. What else a run left
		// there must never hold the lane. The path is checked before it is
		// looked in: past a link, "no login there" would say nothing.
		if (!entryOrNull(join(lentRoot(lane, root), LOGIN))) {
			try {
				deleteLentDir(lane, root);
			} catch (err) {
				if (err instanceof CodexBlockedError) throw err;
				lines.push(
					`codex: mfw could not delete ${dirname(root)}. The login is not in it; delete it by hand`,
				);
			}
		}
	}
	rmSync(unswapped(recordFile(lane)), { force: true });
	syncDir(lane.state);
	return lines;
}

/** Write `change` into the record, which stands and can be believed. */
function amend(
	lane: Lane,
	change: (r: CheckoutRecord) => CheckoutRecord | null,
): void {
	const r = readRecord(lane);
	const next = r && change(r);
	if (next) writeState(unswapped(recordFile(lane)), next);
}

/** Call inside the lock: what a take-back that fails leaves on record. */
function markStopped(lane: Lane): void {
	try {
		amend(lane, (r) => (r.stopped ? null : { ...r, stopped: true }));
	} catch {
		// Not to be believed, or not to be written: what stops the lane then is
		// found by looking, without the record's help.
	}
}

/**
 * Free the lane if its holder and its run are dead. Call inside the lock.
 * Processes that still have the lent dir are of a run nothing supervises any
 * more, so they are ended: at once when the holder gave the login up (its
 * release already tried), and after a while when it died without a word.
 */
function recover(lane: Lane, now: number = Date.now()): string[] {
	let lines: string[];
	try {
		lines = tidy(lane, now);
	} catch (err) {
		markStopped(lane);
		throw err;
	}
	amend(lane, ({ stopped, ...rest }) => (stopped ? rest : null));
	return lines;
}

function tidy(lane: Lane, now: number): string[] {
	const r = readRecord(lane);
	if (!r) return [];
	if (holderAlive(r)) {
		// Seen alive: what was counted against it while it read as dead is
		// forgotten, so a later sighting starts its wait afresh.
		if (r.leftSince !== undefined || r.survived) {
			const {
				leftSince: _since,
				survived: _survived,
				unrecorded: _unrecorded,
				...alive
			} = r;
			writeState(recordFile(lane), alive satisfies CheckoutRecord);
		}
		return [];
	}
	const lines: string[] = [];
	const left = r.root ? processesMounting(lane, r.root) : [];
	if (left.length > 0) {
		const seen = r.leftSince;
		const due =
			r.released === true ||
			(seen !== undefined && now - seen >= CODEX_LEFTOVER_GRACE_MS);
		const turn = due ? endHolders(lane, r, left) : null;
		const still = turn ? turn.left : left;
		if (still.length > 0) {
			const unrecorded = turn?.unrecorded === true;
			if (
				seen === undefined ||
				(due && (!r.survived || unrecorded !== (r.unrecorded === true)))
			) {
				const { unrecorded: _, ...kept } = r;
				writeState(recordFile(lane), {
					...kept,
					leftSince: seen ?? now,
					...(due ? { survived: true as const } : {}),
					...(unrecorded ? { unrecorded: true as const } : {}),
				} satisfies CheckoutRecord);
			}
			return [];
		}
		lines.push(`codex: mfw ended ${listed(left)} left over from ${byWhom(r)}`);
	}
	return [...lines, ...reclaim(lane, r)];
}

/**
 * Write down that `pids` are about to be signalled, and say so on stderr. The
 * same processes surviving and being tried again are one entry, said once.
 */
function recordKill(lane: Lane, r: CheckoutRecord, pids: number[]): void {
	const now = new Date().toISOString();
	const [newest, ...older] = readKills(lane);
	const again =
		newest !== undefined &&
		newest.runId === r.holder.runId &&
		newest.survived.length > 0 &&
		newest.pids.join() === pids.join();
	const entry: CodexKill = again
		? { ...newest, last: now, times: newest.times + 1 }
		: {
				at: now,
				last: now,
				times: 1,
				pids,
				from: HOLDER_WORDS[r.holder.what],
				runId: r.holder.runId,
				survived: [],
			};
	const rest = again ? older : [...(newest ? [newest] : []), ...older];
	writeState(killsFile(lane), [entry, ...rest].slice(0, KILLS_KEPT));
	if (!again) console.warn(`codex: mfw is ending ${codexKillWords(entry)}`);
}

/** Add to the newest entry which of its processes the signal did not end. */
function recordSurvivors(lane: Lane, still: readonly number[]): void {
	const [newest, ...older] = readKills(lane);
	if (!newest) return;
	const survived = newest.pids.filter((pid) => still.includes(pid));
	writeState(killsFile(lane), [{ ...newest, survived }, ...older]);
}

/** How one turn at ending the holders went. */
interface Turn {
	/** The processes that still have the lent dir. */
	left: number[];
	/** True: it sent no signal, because its record could not be written. */
	unrecorded: boolean;
}

/**
 * The one place mfw signals a process for this login. It records the signal
 * before it sends it, here and in no caller's hands, so no look that tidies on
 * its way can end a process unseen; what cannot be recorded is not signalled.
 * Call inside the lock.
 */
function endHolders(
	lane: Lane,
	r: CheckoutRecord,
	found: readonly number[],
	mounting: (root: string) => number[] = (root) =>
		processesMounting(lane, root),
): Turn {
	const root = lentRoot(lane, r.root ?? "");
	const marker = lentMarker(lane, root);
	/** When the process `pid` names started, if it has the lent dir now. */
	const identity = (pid: number): string | null => {
		const start = processStartTime(pid);
		return start !== null && mountsLent(pid, marker) ? start : null;
	};
	// A daemon holds the login itself for a review: never its own end.
	const seen = new Map<number, string>();
	for (const pid of found) {
		const start = pid === process.pid ? null : identity(pid);
		if (start !== null) seen.set(pid, start);
	}
	const targets = [...seen.keys()];
	if (targets.length === 0) return { left: mounting(root), unrecorded: false };
	try {
		recordKill(lane, r, targets);
	} catch (err) {
		console.warn(
			`codex: mfw could not record that it was ending ${listed(targets)} (${(err as NodeJS.ErrnoException).code ?? "unexpected error"}), so it signals nothing`,
		);
		return { left: [...found], unrecorded: true };
	}
	for (const [pid, start] of seen) {
		// Right before the signal: still that process, and still holding it. A
		// pid is reused, and writing the record took a while.
		if (identity(pid) !== start) continue;
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// Already gone.
		}
	}
	Bun.sleepSync(END_WAIT_MS);
	const still = mounting(root);
	try {
		recordSurvivors(lane, still);
	} catch {
		// The kill itself is on record.
	}
	return { left: still, unrecorded: false };
}

/**
 * Return a login a dead holder never returned. Safe at any time: a holder that
 * lives is left alone, and its run with it. Boot, `agents status`, every
 * acquire and everything that asks whether it must wait call it.
 */
export function recoverCodexCheckout(
	mfwHome: string,
	now: number = Date.now(),
): string[] {
	return lookAfterCodexLogin(mfwHome, now).lines;
}

/**
 * {@link recoverCodexCheckout}, saying too whether it failed with nothing else
 * to say so: what a look at the lane finds is left to the note and the status,
 * and anything else is a line of its own.
 */
export function lookAfterCodexLogin(
	mfwHome: string,
	now: number = Date.now(),
): { lines: string[]; failed: boolean } {
	const lane = openLane(mfwHome);
	if (!lstatOrNull(recordFile(lane))) return { lines: [], failed: false };
	// What cannot be worked is left as it is, with all it names.
	try {
		const lines = exclusively(lane, () => recover(lane, now));
		return { lines, failed: false };
	} catch (err) {
		const blocked = blockedBy(lane, err);
		if (!blocked) throw err;
		if (whatStands(mfwHome)) return { lines: [], failed: false };
		return {
			lines: [
				`codex: mfw could not look after the codex login: ${blocked.says}. Fix: ${blocked.fix}`,
			],
			failed: true,
		};
	}
}

type CodexHolder = { what: CodexHolderKind; runId?: string; desk?: string };

/**
 * Whether the lane is claimed for the very run `holder` names: that id, and for
 * a desk, a claim that states that desk. One that states none (an earlier
 * mfw's) cannot be told to be anyone's, so no desk takes it while it lives. A
 * launcher states no desk, and is started only by the desk that has just
 * claimed for it.
 */
const claimedFor = (r: CheckoutRecord, holder: CodexHolder): boolean =>
	r.claim !== undefined &&
	holder.runId !== undefined &&
	r.holder.runId === holder.runId &&
	(holder.desk === undefined || r.claim.desk === holder.desk);

/** The refusal for a record that stood after a recovery: it keeps the login. */
function busyWith(lane: Lane, r: CheckoutRecord): CodexLoginBusyError {
	const alive = holderAlive(r);
	const left = !alive && r.root ? processesMounting(lane, r.root) : [];
	const hold: CodexHold = {
		what: r.holder.what,
		words: HOLDER_WORDS[r.holder.what],
		runId: r.holder.runId,
		since: r.since,
		claimed: r.claim !== undefined,
		alive,
		leftover: left,
		survived: r.survived === true,
		unrecorded: r.unrecorded === true,
		leftSince: r.leftSince ?? null,
		unusedUntil: unusedClaim(r),
	};
	return busy(
		lane,
		// Gone between the two looks: the next one frees it.
		waitOf(lane, hold) ?? {
			holder: r.holder.what,
			says: `${hold.words} is just letting go of it`,
			runId: r.holder.runId,
			pids: [],
		},
	);
}

/** Tasks stand back for a consumer that is waiting; the others do not. */
const isTaskWork = (what: CodexHolderKind): boolean =>
	what === "task" || what === "repair";

/** Write this process down as the holder. Call inside the lock. */
function hold(
	lane: Lane,
	holder: CodexHolder,
	claim?: CheckoutRecord["claim"],
): string {
	const start = processStartTime(process.pid);
	if (start === null) throw new Error("cannot identify this process");
	const record: CheckoutRecord = {
		version: 1,
		id: randomUUID(),
		holder: {
			what: holder.what,
			runId: holder.runId ?? null,
			pid: process.pid,
			start,
			bootId: bootId(),
		},
		root: null,
		lent: null,
		...(claim ? { claim } : {}),
		since: new Date().toISOString(),
	};
	// A task never clears another consumer's reservation. First, so that a
	// removal that is refused leaves nobody written down as having the login.
	if (!isTaskWork(holder.what)) {
		unswapped(lane.state);
		rmSync(reservationFile(lane), { force: true });
	}
	writeState(recordFile(lane), record);
	return record.id;
}

/**
 * Take the lane for this process, or throw {@link CodexLoginBusyError}. The
 * launcher of a run that claimed it takes the claim over.
 */
export function acquireCodexLogin(
	mfwHome: string,
	holder: CodexHolder,
): CodexTicket & { lines: string[] } {
	const lane = openLane(mfwHome);
	return taking(mfwHome, lane, () => {
		usableStateDir(lane);
		return exclusively(lane, () => {
			const lines = recover(lane);
			const current = readRecord(lane);
			if (current && !claimedFor(current, holder))
				throw busyWith(lane, current);
			return { id: hold(lane, holder), lines };
		});
	});
}

/**
 * Claim the lane for a run that is about to start, or throw
 * {@link CodexLoginBusyError}. Nothing moves. Claiming again for the same run
 * renews the claim.
 */
export function claimCodexLogin(
	mfwHome: string,
	holder: { what: CodexHolderKind; runId: string; desk?: string },
	now: number = Date.now(),
): void {
	const lane = openLane(mfwHome);
	const claim = () => {
		recover(lane);
		loanFoldersPlain(lane);
		const current = readRecord(lane);
		if (current && !claimedFor(current, holder)) throw busyWith(lane, current);
		const waiter =
			!current && isTaskWork(holder.what) ? reservedFor(lane, now) : null;
		if (waiter) throw busy(lane, waiter);
		// A renewal by the launcher keeps the claim its desk's.
		const desk = holder.desk ?? current?.claim?.desk;
		hold(lane, holder, {
			until: now + CODEX_CLAIM_MS,
			...(desk === undefined ? {} : { desk }),
		});
	};
	taking(mfwHome, lane, () => {
		usableStateDir(lane);
		exclusively(lane, claim);
	});
}

/**
 * Drop a run's claim, for a run that will not take the login after all. A desk
 * names itself, and drops only a claim it made. The process that was about to
 * launch the run names no desk.
 */
export function releaseCodexClaim(
	mfwHome: string,
	runId: string,
	desk?: string,
): void {
	const lane = openLane(mfwHome);
	if (!lstatOrNull(recordFile(lane))) return;
	const drop = () => {
		const r = readRecord(lane);
		if (
			r?.claim &&
			r.holder.runId === runId &&
			(desk === undefined || r.claim.desk === desk)
		) {
			unswapped(lane.state);
			rmSync(recordFile(lane), { force: true });
			syncDir(lane.state);
		}
	};
	unless(
		lane,
		() => exclusively(lane, drop),
		() => {},
	);
}

const owned = (lane: Lane, ticket: CodexTicket): CheckoutRecord => {
	const r = readRecord(lane);
	if (r?.id !== ticket.id) throw new Error("the codex login is not yours");
	return r;
};

/**
 * Move the login into `root`, a new directory under the checkout area. The
 * record naming `root` is on disk before the file moves.
 */
export function lendCodexLogin(
	mfwHome: string,
	ticket: CodexTicket,
	root: string,
): void {
	const lane = openLane(mfwHome);
	const own = spelledHere(lane.home, root);
	if (own === null) {
		throw new Error("the codex login is lent only into its checkout area");
	}
	const lend = () => {
		const record = owned(lane, ticket);
		const loginDir = fleetLoginDir(lane.home, "codex");
		const st = lstatOrNull(join(loginDir, LOGIN));
		if (!st) {
			throw new Error(
				"there is no codex login to lend: run `mfw agents login codex`",
			);
		}
		const lending = {
			...record,
			root: own,
			lent: null,
		} satisfies CheckoutRecord;
		writeState(recordFile(lane), lending);
		moveLoginFile(
			unswapped(loginDir),
			lentRoot(lane, own),
			LOGIN,
			MAX_LOGIN_BYTES,
		);
		syncDir(own);
		syncDir(loginDir);
		// Read after the move, which itself moves the change time. No sandbox has
		// the dir yet; dying before this leaves a loan no run ever saw.
		const moved = lstatOrNull(join(own, LOGIN));
		writeState(recordFile(lane), {
			...lending,
			lent: moved ? marksOf(moved) : null,
		} satisfies CheckoutRecord);
	};
	taking(mfwHome, lane, () => {
		// A link on the way there is the owner's to put right, and is named.
		lentRoot(lane, own);
		exclusively(lane, lend);
	});
}

/**
 * Give the login back once the sandbox has exited. Waits for the last of its
 * processes, kills any that stay, and only then touches the file. If one still
 * cannot be shown dead, the lane stays held and a later call returns it.
 */
export function releaseCodexLogin(
	mfwHome: string,
	ticket: CodexTicket,
	/** Who still has the lent dir; a test passes what cannot be made. */
	mounting?: (root: string) => number[],
): string[] {
	const lane = openLane(mfwHome);
	const done: Done = {};
	try {
		return giveBack(
			lane,
			ticket,
			mounting ?? ((root) => processesMounting(lane, root)),
			done,
		);
	} catch (err) {
		giveUp(lane, ticket);
		const said = unfinished(lane, err, done);
		if (said === null) throw err;
		return [said];
	}
}

/**
 * A holder whose release did not finish is done with the login all the same.
 * Said so, every later look tries again, however long the holder lives on: the
 * daemon holds the login itself for a review.
 */
function giveUp(lane: Lane, ticket: CodexTicket): void {
	// This process knows it whatever can be written.
	givenUp.add(ticket.id);
	try {
		exclusively(lane, () =>
			amend(lane, (r) =>
				r.id === ticket.id ? { ...r, released: true, stopped: true } : null,
			),
		);
	} catch {
		// Not to be believed, or not to be written: left as it is.
	}
}

/**
 * What a release that did not finish says: where the login is by now, which it
 * knows from how far it got, never from how it failed. Null for a failure to
 * pass on as it is: one that says nothing of the login.
 */
function unfinished(lane: Lane, err: unknown, done: Done): string | null {
	if (done.back || done.aside) {
		const blocked = blockedBy(lane, err);
		if (!blocked) return null;
		const where = done.back
			? "the login is back where mfw keeps it"
			: `what this run left as the login is set aside at ${done.aside}`;
		return `codex: ${where}, but mfw could not finish: ${blocked.says}. Fix: ${blocked.fix}`;
	}
	return err instanceof CodexBlockedError
		? `codex: ${err.says}. The login stays where this run had it. Fix: ${err.fix}`
		: null;
}

function giveBack(
	lane: Lane,
	ticket: CodexTicket,
	mounting: (root: string) => number[],
	done: Done,
): string[] {
	const record = owned(lane, ticket);
	if (record.root) {
		const until = Date.now() + GONE_WAIT_MS;
		let left = mounting(record.root);
		while (left.length > 0 && Date.now() < until) {
			Bun.sleepSync(POLL_MS);
			left = mounting(record.root);
		}
		let unrecorded = false;
		if (left.length > 0) {
			const stayed = left;
			const turn = exclusively(lane, () =>
				endHolders(lane, owned(lane, ticket), stayed, mounting),
			);
			({ left, unrecorded } = turn);
		}
		if (left.length > 0) {
			exclusively(lane, () => {
				const { unrecorded: _, ...mine } = owned(lane, ticket);
				writeState(recordFile(lane), {
					...mine,
					released: true,
					leftSince: Date.now(),
					survived: true,
					...(unrecorded ? { unrecorded: true as const } : {}),
				} satisfies CheckoutRecord);
			});
			const next = unrecorded
				? `${CANNOT_RECORD}. It tries the record again at its next look`
				: "mfw tries again to end them";
			return [
				`codex: the login stays lent: processes ${left.join(", ")} of this run are still alive. ${next}. Once they are gone mfw takes it back at its next look: before the next Codex start, at \`mfw agents status codex\`, or when the server starts`,
			];
		}
	}
	return exclusively(lane, () => reclaim(lane, owned(lane, ticket), done));
}
