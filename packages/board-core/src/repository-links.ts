/**
 * The links in a git directory, and whether one leads out of it. Folders are
 * read by the bytes of their names, so that nothing below one goes unseen, and a
 * link is held to the rule of `repository-path.ts`: its own path and every path
 * it leads through. Nothing a listing named is passed over unless it is shown to
 * be gone.
 *
 * Two walks. `linkedOut` runs before every git command and skips the stores.
 * `storeRefusal` looks through the large-file and annex stores, which can hold
 * any number of folders, where something new could have arrived, and leaves the
 * thread to others as it goes.
 */
import {
	type Dirent,
	lstatSync,
	readdirSync,
	readlinkSync,
	type Stats,
	statSync,
} from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { RefusedPathError } from "./confined.ts";
import { walkLinks } from "./link-walk.ts";
import { entryAt } from "./presence.ts";
import {
	exactText,
	type Followed,
	follow,
	perProcessPath,
	shownBytes,
	unlooked,
} from "./repository-path.ts";

/** The folders of a git directory that the owner's large-file filters fill. */
const STORES: readonly string[] = ["lfs", "annex"];

/**
 * Not looked through before every command: mfw's git runs no hook, goes into a
 * submodule's repository only as a repository checked by itself, and a large
 * store would hold the server on each one (`storeRefusal` looks there).
 */
const NOT_WALKED: ReadonlySet<string> = new Set([
	"hooks",
	"modules",
	...STORES,
]);

/**
 * Links that may lead elsewhere: the hooks (mfw's git runs none; `initRefusal`
 * is asked where git would write there), and a file git only reads. Not through
 * a place of each process's own.
 */
const MAY_LEAD_OUT: readonly string[] = ["hooks", join("info", "exclude")];

const SLASH = Buffer.from("/");
const within = (folder: Buffer, name: string | Buffer): Buffer =>
	Buffer.concat([folder, SLASH, Buffer.from(name)]);
const isAtOrUnder = (path: string, folder: string): boolean =>
	path === folder || path.startsWith(`${folder}/`);

const codeOf = (e: unknown): string | undefined =>
	(e as NodeJS.ErrnoException).code;

/**
 * A git directory, and the common one of a linked worktree, with no link on the
 * way to either.
 */
function ownFolders(gitDir: string, commonDir: string): string[] {
	const own = [gitDir, commonDir].map((dir) => {
		const followed = follow(dir);
		if ("at" in followed) return followed.at;
		throw unlooked(dir, new Error("it is not there"));
	});
	return [...new Set(own)];
}

/** A folder or a link; a listing's other entries lead nowhere. */
interface Entry {
	name: Buffer;
	link: boolean;
}

interface Listing {
	entries: Entry[];
	/** Everything the folder holds. */
	count: number;
}

type Typed = Pick<Stats, "isDirectory" | "isSymbolicLink">;

function take(entries: Entry[], name: Buffer, type: Typed): void {
	if (type.isSymbolicLink()) entries.push({ name, link: true });
	else if (type.isDirectory()) entries.push({ name, link: false });
}

/**
 * Whether a string listing gives every name as it is: bytes that are not UTF-8
 * read as U+FFFD (`repository-links.test.ts` holds Bun to that). Where one may
 * have been read so, the names are read again as bytes.
 */
const asTheyAre = (listed: readonly Dirent[]): boolean =>
	!listed.some((e) => e.name.includes("�"));

/** The entry a string listing gave, by the bytes of its name. */
function keep(entries: Entry[], e: Dirent): void {
	if (e.isSymbolicLink() || e.isDirectory()) {
		take(entries, Buffer.from(e.name), e);
	}
}

/** The entry `name` of `folder`, by its own bytes; none where they name nothing. */
function look(entries: Entry[], folder: Buffer, name: Buffer): void {
	const st = lstatSync(within(folder, name), { throwIfNoEntry: false });
	if (st) take(entries, name, st);
}

function list(folder: Buffer): Listing {
	const typed = readdirSync(folder, { withFileTypes: true });
	const entries: Entry[] = [];
	if (asTheyAre(typed)) {
		for (const e of typed) keep(entries, e);
		return { entries, count: typed.length };
	}
	const names = readdirSync(folder, { encoding: "buffer" });
	for (const name of names) look(entries, folder, Buffer.from(name));
	return { entries, count: names.length };
}

/**
 * A folder this large, by its own size, is read off the thread even where only
 * its bytes name it. Bun keeps the byte path given to such a read for good, so
 * the many small folders are read on the thread instead, one at a time.
 */
const LARGE_FOLDER = 128 * 1024;

/** `list` without holding the thread, which `leave` gives up between names. */
async function listLater(
	folder: Buffer,
	leave: () => Promise<void>,
): Promise<Listing> {
	const path = folder.toString();
	const byText = Buffer.from(path).equals(folder);
	const entries: Entry[] = [];
	if (byText) {
		const typed = await readdir(path, { withFileTypes: true });
		if (asTheyAre(typed)) {
			for (const e of typed) {
				await leave();
				keep(entries, e);
			}
			return { entries, count: typed.length };
		}
	}
	const names = byText
		? await readdir(path, { encoding: "buffer" })
		: (lstatSync(folder).size ?? 0) > LARGE_FOLDER
			? await readdir(folder, { encoding: "buffer" })
			: readdirSync(folder, { encoding: "buffer" });
	for (const name of names) {
		await leave();
		look(entries, folder, Buffer.from(name));
	}
	return { entries, count: names.length };
}

/** The folders in `folder`, by the bytes of their names; links are none. */
export async function foldersIn(folder: Buffer): Promise<Buffer[]> {
	const { entries } = await listLater(folder, leave);
	return entries.filter((e) => !e.link).map((e) => within(folder, e.name));
}

/**
 * Why a folder that was named and could not be listed is refused; null only
 * where its own bytes show it gone, or a file now: git removes its own as it
 * works.
 */
export function unlisted(folder: Buffer, e: unknown): RefusedPathError | null {
	if (codeOf(e) === "ENOENT" || codeOf(e) === "ENOTDIR") {
		try {
			const now = lstatSync(folder, { throwIfNoEntry: false });
			if (!now || now.isFile()) return null;
		} catch (changed) {
			// Something above it turned into something else meanwhile.
			return unlooked(folder, changed);
		}
	}
	return unlooked(folder, e);
}

/**
 * What the link at `path` is refused for, or the folder it leads to, which is
 * inside the git directory.
 */
function judgeLink(
	path: Buffer,
	own: readonly string[],
): { refusal: RefusedPathError } | { folder: Buffer | null } {
	const mayLeadOut = own.some((dir) =>
		MAY_LEAD_OUT.some((name) => path.equals(Buffer.from(join(dir, name)))),
	);
	try {
		if (mayLeadOut) {
			const walked = walkLinks(path);
			return "perProcess" in walked
				? { refusal: perProcessPath(path, walked) }
				: { folder: null };
		}
		const target = readlinkSync(path, { encoding: "buffer" });
		const link = exactText(path);
		if (link === null || exactText(target) === null) {
			return {
				refusal: new RefusedPathError("git-odd-path", "git-path", {
					link: shownBytes(path),
					target: shownBytes(target),
				}),
			};
		}
		const followed = follow(link);
		const [code, reached] = judged(followed);
		const inside = own.some((dir) => isAtOrUnder(reached, dir));
		if (inside && code === null) {
			const isFolder = statSync(reached, { throwIfNoEntry: false });
			return {
				folder: isFolder?.isDirectory() ? Buffer.from(reached) : null,
			};
		}
		return {
			refusal: new RefusedPathError(
				inside && code !== null ? code : "git-part-linked",
				"git-part",
				{ path: link, target: reached },
			),
		};
	} catch (e) {
		return { refusal: unlooked(path, e) };
	}
}

/** What is wrong with where a link was followed to, if anything, and where. */
function judged(
	followed: Followed,
): ["git-part-dangling" | "git-part-through" | "link-loop" | null, string] {
	if ("at" in followed) return [null, followed.at];
	if ("missing" in followed) return ["git-part-dangling", followed.missing];
	if ("throughFile" in followed) {
		return ["git-part-through", followed.throughFile];
	}
	return ["link-loop", followed.loop];
}

/**
 * A link in a git directory that leads out of it, which git writes through, or a
 * part of it that cannot be read. The stores are not looked through here.
 */
export function linkedOut(
	gitDir: string,
	commonDir: string,
): RefusedPathError | null {
	let at: Buffer = Buffer.from(gitDir);
	try {
		const own = ownFolders(gitDir, commonDir);
		const queue: Buffer[] = own.map((dir) => Buffer.from(dir));
		const seen = new Set(queue.map((folder) => folder.toString("latin1")));
		const walk = (folder: Buffer) => {
			const key = folder.toString("latin1");
			if (seen.has(key)) return;
			seen.add(key);
			queue.push(folder);
		};
		for (const folder of queue) {
			at = folder;
			let entries: Entry[];
			try {
				entries = list(folder).entries;
			} catch (e) {
				const refusal = unlisted(folder, e);
				if (refusal) return refusal;
				continue;
			}
			const top = own.includes(folder.toString());
			for (const entry of entries) {
				const path = within(folder, entry.name);
				if (entry.link) {
					const found = judgeLink(path, own);
					if ("refusal" in found) return found.refusal;
					if (found.folder) walk(found.folder);
				} else if (!(top && NOT_WALKED.has(entry.name.toString()))) {
					walk(path);
				}
			}
		}
		return null;
	} catch (e) {
		return unlooked(at, e);
	}
}

/**
 * Where a walk of the stores gives up, so that it ends and what it holds in
 * memory stays bounded. Far above what a project's stores hold.
 */
export const STORE_LIMITS = {
	entries: 20_000_000,
	waiting: 1_000_000,
	/** A walk that gets nowhere for this long, in ms, is given up. */
	stillMs: 120_000,
};

/** What a caller may see of a walk, or put in its way. */
export interface StoreWatch {
	/** Said where the walk has to wait for another to end first. */
	queued?: () => void;
	/** Awaited before a folder is read: for a test, a read that hangs. */
	before?: (folder: Buffer) => Promise<void>;
}

/** Folders one walk reads at once. */
const AT_ONCE = 16;
/** The longest the walks keep the thread before they let others run, in ms. */
const SLICE_MS = 8;

/** Since when the walks have had the thread: one clock for all of them. */
let sliceStart = 0;
let leaving: Promise<void> | null = null;

/** Lets others have the thread where the walks have had it long enough. */
async function leave(): Promise<void> {
	if (!leaving && performance.now() - sliceStart <= SLICE_MS) return;
	leaving ??= new Promise<void>((done) => setImmediate(done)).then(() => {
		sliceStart = performance.now();
		leaving = null;
	});
	await leaving;
}

/** The walk of the stores that was asked for last, and how many have not ended. */
let lastWalk: Promise<unknown> = Promise.resolve();
let walks = 0;

/**
 * A link below `lfs` or `annex` that leads out of the git directory, or why the
 * stores could not be looked through to the end. Asked where something new
 * could have arrived: at attach, and before the board tool commits.
 *
 * One walk goes at a time: several at once kept the thread for far longer than
 * any one of them does. So none may go on for ever, getting nowhere.
 */
export function storeRefusal(
	gitDir: string,
	commonDir: string,
	limits: Readonly<Partial<typeof STORE_LIMITS>> = {},
	watch: StoreWatch = {},
): Promise<RefusedPathError | null> {
	if (walks > 0) watch.queued?.();
	walks++;
	const walk = lastWalk.then(async () => {
		try {
			const own = ownFolders(gitDir, commonDir);
			return await walkStores(own, { ...STORE_LIMITS, ...limits }, watch);
		} catch (e) {
			return unlooked(gitDir, e);
		} finally {
			walks--;
		}
	});
	lastWalk = walk;
	return walk;
}

async function walkStores(
	own: readonly string[],
	limits: Readonly<typeof STORE_LIMITS>,
	watch: StoreWatch,
): Promise<RefusedPathError | null> {
	// A store that is itself a link is judged with the rest of the directory.
	const roots = own
		.flatMap((dir) => STORES.map((name) => join(dir, name)))
		.filter((path) => entryAt(path)?.isDirectory());
	const waiting: Buffer[] = roots.map((path) => Buffer.from(path));
	const linked = new Set<string>();
	const reading = new Map<Promise<void>, Buffer>();
	let count = 0;
	/** What has been done, for the watch to see that the walk gets on. */
	let steps = 0;
	const step = () => {
		steps++;
		return leave();
	};
	let refusal: RefusedPathError | null = null;

	const visit = async (folder: Buffer): Promise<void> => {
		let found: Listing;
		try {
			await watch.before?.(folder);
			found = await listLater(folder, step);
		} catch (e) {
			refusal ??= unlisted(folder, e);
			return;
		}
		count += found.count;
		// Also after a folder that holds nothing to look at.
		await step();
		for (const entry of found.entries) {
			await step();
			if (refusal) return;
			const path = within(folder, entry.name);
			if (!entry.link) {
				waiting.push(path);
				continue;
			}
			const judgedLink = judgeLink(path, own);
			if ("refusal" in judgedLink) {
				refusal ??= judgedLink.refusal;
				return;
			}
			// Into a store, it is looked through already.
			const to = judgedLink.folder;
			if (!to || roots.some((root) => isAtOrUnder(to.toString(), root))) {
				continue;
			}
			const key = to.toString("latin1");
			if (!linked.has(key)) {
				linked.add(key);
				waiting.push(to);
			}
		}
		if (count > limits.entries || waiting.length > limits.waiting) {
			refusal ??= new RefusedPathError("git-store-unfinished", "git-stores", {
				path: shownBytes(folder),
			});
		}
	};

	// One timer for the whole walk, gone with it. It sees a read that never
	// returns; nothing can see one that holds the thread.
	let stalled = false;
	let wake = () => {};
	let seen = -1;
	const still = setInterval(() => {
		stalled = steps === seen;
		seen = steps;
		if (stalled) wake();
	}, limits.stillMs);
	try {
		while (!stalled && (reading.size > 0 || (!refusal && waiting.length > 0))) {
			while (!refusal && reading.size < AT_ONCE) {
				const folder = waiting.pop();
				if (!folder) break;
				const job: Promise<void> = visit(folder)
					// Never left unhandled, and never taken for a store that is clean.
					.catch((e: unknown) => {
						refusal ??= unlooked(folder, e);
					})
					.finally(() => reading.delete(job));
				reading.set(job, folder);
			}
			if (reading.size === 0) continue;
			await new Promise<void>((done) => {
				wake = done;
				void Promise.race(reading.keys()).then(done);
			});
		}
	} finally {
		clearInterval(still);
		wake = () => {};
	}
	const [held] = reading.values();
	if (stalled && held) {
		refusal ??= new RefusedPathError("git-store-stalled", "git-stores", {
			path: shownBytes(held),
		});
	}
	return refusal;
}
