/**
 * Repository content must never make mfw read, write or delete outside the
 * folder that content belongs to. Every path that a repository can shape (the
 * board and everything on it, `.mfw/`, docs, a working tree) is reached
 * through a `ConfinedDir`, at the moment it is used.
 *
 * The rule the code keeps: the kernel never follows a link while mfw reads or
 * changes something. Each folder on the way is opened relative to the one
 * before it (`/proc/self/fd/<n>/<name>`, which is `openat`) and refuses a link;
 * the last step is a call that does not follow one either. A link is followed
 * only by reading where it leads, checking that this is still inside the root,
 * and walking again from the root to that place under the same rule. So a
 * folder swapped for a link between a check and a use is refused, not
 * followed, and a `git pull` that replaces a folder with a link takes effect
 * on the very next use.
 *
 * What this cannot cover, because it needs a program that can already write
 * outside the root (which no commit can do): a folder mfw holds open that is
 * moved out of the root while it works in it; a hard link to an outside file;
 * a mount below the root. And a path handed to another program (git, tmux, a
 * sandbox bind) is checked here and opened there, a moment later.
 */

import { randomBytes } from "node:crypto";
import {
	constants,
	type Dirent,
	lstatSync,
	realpathSync,
	type Stats,
} from "node:fs";
import {
	type FileHandle,
	readFile as fsReadFile,
	lstat,
	mkdir,
	open,
	readdir,
	readlink,
	realpath,
	rename,
	rmdir,
	unlink,
} from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
	shownBytes,
	strictText,
	textOf,
	type Walked,
	walkLinks,
} from "./link-walk.ts";
import {
	quoted,
	type RefusalArea,
	type RefusalCode,
	type RefusalFacts,
	refusalSentence,
} from "./refusal-text.ts";

/**
 * A path mfw will not use. The message is a fixed sentence (`refusal-text.ts`);
 * `facts` holds what it is about, which may be repository content and is only
 * ever shown in a quote frame.
 */
export class RefusedPathError extends Error {
	readonly code = "MFW_REFUSED_PATH";
	constructor(
		readonly reason: RefusalCode,
		readonly area: RefusalArea,
		readonly facts: RefusalFacts,
	) {
		super(refusalSentence(reason, area));
		this.name = "RefusedPathError";
	}
}

/**
 * Told every refusal the guard raises, with a way to ask later whether it still
 * holds: a host lists what it is leaving out, whatever its caller did with the
 * error.
 */
type RefusalListener = (
	refusal: RefusedPathError,
	stillRefused: () => boolean,
) => void;

// One per process, even when a bundle holds this module twice.
const HEARING = Symbol.for("mfw.refusal-listeners");
const heard = globalThis as unknown as {
	[HEARING]?: Set<RefusalListener>;
};

function listeners(): Set<RefusalListener> {
	heard[HEARING] ??= new Set();
	return heard[HEARING];
}

export function onRefusal(listener: RefusalListener): () => void {
	listeners().add(listener);
	return () => void listeners().delete(listener);
}

/** Set while a refusal is only being asked about again. */
let asking = false;

export function isRefusedPath(e: unknown): e is RefusedPathError {
	return (e as { code?: unknown } | null)?.code === "MFW_REFUSED_PATH";
}

interface ConfinedOptions {
	/** What kind of folder this is, which words a refusal. */
	area: RefusalArea;
	/**
	 * `inside`: a link below the root is followed when it ends inside the root.
	 * `none`: nothing below the root may be a link.
	 */
	links: "inside" | "none";
	/** A root mfw itself makes when it first writes below it. */
	createRoot?: boolean;
	/** Whether these root-relative segments may not be reached. */
	offLimits?: (segments: readonly string[]) => boolean;
	/** Names that, first below the root, must be real folders even with `inside`. */
	solid?: readonly string[];
	/** The resolved path the root had when it was accepted, if it was pinned. */
	pinned?: () => string | undefined;
}

const DIR = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const LEAF = constants.O_NOFOLLOW | constants.O_NONBLOCK;
const MAX_HOPS = 32;
const REMOVE_BATCH = 32;

const self = (dir: FileHandle): string => `/proc/self/fd/${dir.fd}`;
const at = (dir: FileHandle, name: string): string => `${self(dir)}/${name}`;
const errno = (e: unknown): string | undefined =>
	(e as NodeJS.ErrnoException | null)?.code;
const isLinkErrno = (e: unknown): boolean =>
	errno(e) === "ELOOP" || errno(e) === "ENOTDIR";
const absent = (e: unknown): boolean =>
	errno(e) === "ENOENT" || errno(e) === "ENOTDIR";

const outsideOf = (root: string, path: string): boolean => {
	const rel = relative(root, path);
	return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
};

const quiet = (h: FileHandle): Promise<void> => h.close().catch(() => {});

/** One name of one folder: nothing that could step anywhere else. */
function plainName(name: string): string {
	if (name === "" || name === "." || name === ".." || /[/\0]/.test(name)) {
		throw new Error(`not a file name: ${quoted(name)}`);
	}
	return name;
}

/** Where a link below a guard leads, or why the guard does not follow it. */
type Led =
	| {
			refused: "git-part-unread" | "link-process" | "link-odd" | "link-loop";
			target?: string;
	  }
	/** `stops`: the code any program gets that tries to open it. */
	| { target: string; stops?: "ENOENT" | "ENOTDIR" };

/**
 * Follows `link` as the kernel does for any program. Not `realpath`: Bun's
 * follows `/proc` as mfw's own, puts another name in place of one that is no
 * text, and reads on past a file where a `..` follows it.
 */
function ledBy(link: string): Led {
	let walked: Walked;
	try {
		walked = walkLinks(Buffer.from(link), (to) => strictText(to) !== null);
	} catch {
		return { refused: "git-part-unread" };
	}
	if ("perProcess" in walked) {
		return { refused: "link-process", target: textOf(walked.perProcess) };
	}
	if ("odd" in walked) {
		return { refused: "link-odd", target: shownBytes(walked.target) };
	}
	if ("loop" in walked) return { refused: "link-loop" };
	if ("at" in walked) return { target: textOf(walked.at) };
	if ("throughFile" in walked) {
		return { target: textOf(walked.throughFile), stops: "ENOTDIR" };
	}
	const target = textOf(walked.missing);
	return walked.climbs ? { target, stops: "ENOENT" } : { target };
}

interface Located {
	/** The real folder holding `name`, held open. The caller closes it. */
	dir: FileHandle;
	/** The last segment, or null when the path is the root itself (`dir`). */
	name: string | null;
	/** The resolved path of the root, and the segments below it. */
	rootReal: string;
	segments: string[];
}

export class ConfinedDir {
	/** The folder, as the caller spells it. */
	readonly root: string;

	constructor(
		root: string,
		private readonly options: ConfinedOptions,
	) {
		this.root = resolve(root);
	}

	private refuse(
		reason: RefusalCode,
		path: string,
		about: { link?: string; target?: string } = {},
	): never {
		const refusal = new RefusedPathError(reason, this.options.area, {
			root: this.root,
			path,
			...about,
		});
		// A path that changed under a call is a race, not a standing refusal.
		if (!asking && reason !== "changed") {
			for (const tell of listeners()) {
				tell(refusal, () => this.stillRefuses(path, reason));
			}
		}
		throw refusal;
	}

	private stillRefuses(path: string, reason: RefusalCode): boolean {
		asking = true;
		try {
			this.checkSync(path);
			if (reason !== "special") return false;
			const st = lstatSync(resolve(this.root, path));
			return !st.isFile() && !st.isDirectory();
		} catch (e) {
			return isRefusedPath(e);
		} finally {
			asking = false;
		}
	}

	/** The same guard, wording its refusals for another kind of folder. */
	as(area: RefusalArea): ConfinedDir {
		return new ConfinedDir(this.root, { ...this.options, area });
	}

	/** The root-relative segments of `path` (absolute, or relative to the root). */
	private segmentsOf(path: string): string[] {
		const full = resolve(this.root, path);
		if (path.includes("\0") || outsideOf(this.root, full)) {
			this.refuse("outside-path", path);
		}
		const rel = relative(this.root, full);
		return rel === "" ? [] : rel.split(sep);
	}

	private allowed(segments: readonly string[], path: string): void {
		if (this.options.offLimits?.(segments)) this.refuse("off-limits", path);
	}

	private async openRoot(
		create?: boolean,
	): Promise<{ handle: FileHandle; real: string }> {
		if (create && this.options.createRoot) {
			await mkdir(this.root, { recursive: true });
		}
		const real = this.options.pinned?.() ?? (await realpath(this.root));
		let handle: FileHandle;
		try {
			handle = await open(real, DIR);
		} catch (e) {
			// A link or a file in the accepted folder's place. A folder that is
			// simply not there (a branch without it is checked out) stays an
			// ordinary ENOENT: nothing can be read from it.
			if (this.options.pinned?.() && isLinkErrno(e)) this.moved();
			throw e;
		}
		// The kernel's own name for what was opened: it differs when any folder on
		// the way became a link, and cannot be read at all without /proc.
		let now: string;
		try {
			now = await readlink(self(handle));
		} catch (e) {
			await quiet(handle);
			throw new Error(
				`mfw needs /proc to open files safely, and ${self(handle)} cannot be read: ${(e as Error).message}`,
			);
		}
		if (now !== real) {
			await quiet(handle);
			this.moved();
		}
		return { handle, real };
	}

	private moved(): never {
		this.refuse("moved", ".");
	}

	/** The segments to walk instead of `segments`, whose `index`th is a link. */
	private async follow(
		rootReal: string,
		segments: readonly string[],
		index: number,
		path: string,
	): Promise<string[]> {
		const shown = segments.slice(0, index + 1).join("/");
		if (
			this.options.links === "none" ||
			(index === 0 && this.options.solid?.includes(segments[0] as string))
		) {
			this.refuse("link-forbidden", path, { link: shown });
		}
		const link = join(rootReal, ...segments.slice(0, index + 1));
		const led = ledBy(link);
		if ("refused" in led) {
			this.refuse(led.refused, path, { link: shown, target: led.target });
		}
		const { target } = led;
		if (outsideOf(rootReal, target)) {
			this.refuse("link-leaves", path, { link: shown, target });
		}
		if (led.stops) {
			throw Object.assign(
				new Error(`${led.stops}: nothing is behind '${link}'`),
				{
					code: led.stops,
				},
			);
		}
		const inside = relative(rootReal, target);
		return [
			...(inside === "" ? [] : inside.split(sep)),
			...segments.slice(index + 1),
		];
	}

	/**
	 * Walk to the folder holding `path`'s last segment, opening each folder from
	 * the one before it. With `followLast`, a link as the last segment is
	 * resolved too, so the returned name is not a link.
	 */
	private async locate(
		path: string,
		opts: { followLast: boolean; create?: boolean },
	): Promise<Located> {
		let segments = this.segmentsOf(path);
		for (let hop = 0; hop <= MAX_HOPS; hop++) {
			this.allowed(segments, path);
			const root = await this.openRoot(opts.create);
			let dir = root.handle;
			if (segments.length === 0) {
				return { dir, name: null, rootReal: root.real, segments };
			}
			let redirect: string[] | null = null;
			try {
				for (let i = 0; i < segments.length - 1 && !redirect; i++) {
					const child = at(dir, segments[i] as string);
					let next: FileHandle;
					try {
						next = await open(child, DIR);
					} catch (e) {
						if (errno(e) === "ENOENT" && opts.create) {
							await mkdir(child).catch((made) => {
								if (errno(made) !== "EEXIST") throw made;
							});
							try {
								next = await open(child, DIR);
							} catch (again) {
								if (!isLinkErrno(again)) throw again;
								if (!(await lstat(child)).isSymbolicLink()) throw again;
								redirect = await this.follow(root.real, segments, i, path);
								continue;
							}
						} else {
							if (!isLinkErrno(e)) throw e;
							if (!(await lstat(child)).isSymbolicLink()) throw e;
							redirect = await this.follow(root.real, segments, i, path);
							continue;
						}
					}
					await quiet(dir);
					dir = next;
				}
				const name = segments[segments.length - 1] as string;
				if (!redirect && opts.followLast) {
					const st = await lstat(at(dir, name)).catch((e) => {
						if (errno(e) === "ENOENT") return null;
						throw e;
					});
					if (st?.isSymbolicLink()) {
						redirect = await this.follow(
							root.real,
							segments,
							segments.length - 1,
							path,
						);
					}
				}
				if (!redirect) {
					return { dir, name, rootReal: root.real, segments };
				}
			} catch (e) {
				await quiet(dir);
				throw e;
			}
			await quiet(dir);
			segments = redirect;
		}
		this.refuse("link-loop", path);
	}

	private async within<T>(
		path: string,
		opts: { followLast: boolean; create?: boolean },
		fn: (found: Located) => Promise<T>,
	): Promise<T> {
		const found = await this.locate(path, opts);
		try {
			return await fn(found);
		} finally {
			await quiet(found.dir);
		}
	}

	/** A call that must not meet a link: one that appeared since the walk is refused. */
	private noLink<T>(path: string, call: Promise<T>): Promise<T> {
		return call.catch((e) => {
			if (errno(e) === "ELOOP") this.refuse("changed", path);
			throw e;
		});
	}

	/**
	 * A guard for one folder below this one, with a tighter root: nothing in it
	 * may lead outside it, and it must stay where it is now.
	 */
	async narrow(path: string, area: RefusalArea): Promise<ConfinedDir> {
		// A refusal on the way to that folder is about what it was to hold.
		const real = await this.as(area).realPath(path);
		return new ConfinedDir(resolve(this.root, path), {
			...this.options,
			area,
			createRoot: false,
			solid: undefined,
			pinned: () => real,
		});
	}

	// ---- reading ---------------------------------------------------------

	/** Open an existing or (with `O_CREAT`) a new file. The caller closes it. */
	async openFile(
		path: string,
		flags: number,
		opts: { mode?: number; parents?: boolean } = {},
	): Promise<FileHandle> {
		return this.within(
			path,
			{ followLast: true, create: opts.parents },
			async (found) => {
				const target =
					found.name === null ? self(found.dir) : at(found.dir, found.name);
				return this.noLink(
					path,
					open(
						target,
						found.name === null ? flags : flags | LEAF,
						opts.mode ?? 0o644,
					),
				);
			},
		);
	}

	/** The open handle of a regular file; a folder fails as `readFile` would. */
	private async openRegular(path: string): Promise<FileHandle> {
		const handle = await this.openFile(path, constants.O_RDONLY);
		try {
			await assertRegular(handle, path, () => this.refuse("special", path));
			return handle;
		} catch (e) {
			await quiet(handle);
			throw e;
		}
	}

	async readFile(path: string): Promise<Buffer> {
		const handle = await this.openRegular(path);
		try {
			// Through `fs.readFile`, given the handle: the one call that reads a
			// whole file, for a test that counts how much a lookup reads.
			return await fsReadFile(handle);
		} finally {
			await quiet(handle);
		}
	}

	async readText(path: string): Promise<string> {
		return (await this.readFile(path)).toString("utf8");
	}

	/** The text, or null when there is no such file. A refusal still throws. */
	async readTextIfPresent(path: string): Promise<string | null> {
		try {
			return await this.readText(path);
		} catch (e) {
			if (absent(e)) return null;
			throw e;
		}
	}

	async readdir(path: string): Promise<Dirent[]> {
		const pinned = await this.pin(path);
		try {
			return await pinned.readdir();
		} finally {
			await pinned.close();
		}
	}

	/** A folder held open, for reading many things below it without walking again. */
	async pin(path: string): Promise<PinnedDir> {
		return this.within(path, { followLast: true }, async (found) => {
			const target =
				found.name === null ? self(found.dir) : at(found.dir, found.name);
			// The root's own handle is reached through a /proc link: only that one is followed.
			const flags =
				found.name === null ? constants.O_RDONLY | constants.O_DIRECTORY : DIR;
			const handle = await this.noLink(path, open(target, flags));
			return new PinnedDir(this, handle, resolve(this.root, path), (sub) =>
				this.allowed(this.segmentsOf(sub), sub),
			);
		});
	}

	/** What the path leads to, links (that stay inside) followed. */
	async stat(path: string): Promise<Stats> {
		return this.within(path, { followLast: true }, async (found) => {
			if (found.name === null) return found.dir.stat();
			const st = await lstat(at(found.dir, found.name));
			if (st.isSymbolicLink()) this.refuse("changed", path);
			return st;
		});
	}

	/** The last segment itself: a link is reported as a link. */
	async lstat(path: string): Promise<Stats> {
		return this.within(path, { followLast: false }, async (found) =>
			found.name === null ? found.dir.stat() : lstat(at(found.dir, found.name)),
		);
	}

	async statIfPresent(path: string): Promise<Stats | null> {
		try {
			return await this.stat(path);
		} catch (e) {
			if (absent(e)) return null;
			throw e;
		}
	}

	async exists(path: string): Promise<boolean> {
		return (await this.statIfPresent(path)) !== null;
	}

	/**
	 * The resolved path, after the same checks. For a program that opens the
	 * path itself: what it opens is checked now, not while it does.
	 */
	async realPath(path: string): Promise<string> {
		return this.within(path, { followLast: true }, async (found) => {
			const folder = await readlink(self(found.dir));
			return found.name === null ? folder : join(folder, found.name);
		});
	}

	/**
	 * The same rule for code that cannot wait: refuses a path that goes through
	 * a link it may not. It checks and returns, so the use that follows is a
	 * separate step; prefer the other methods wherever the caller can await.
	 */
	checkSync(path: string): void {
		const asked = this.segmentsOf(path);
		this.allowed(asked, path);
		let rootReal: string;
		try {
			rootReal = realpathSync(this.root);
		} catch (e) {
			if (absent(e)) return;
			throw e;
		}
		const pinned = this.options.pinned?.();
		if (pinned && pinned !== rootReal) this.moved();
		let current = rootReal;
		for (const [index, segment] of asked.entries()) {
			current = join(current, segment);
			let st: Stats;
			try {
				st = lstatSync(current);
			} catch (e) {
				if (absent(e)) return;
				throw e;
			}
			if (!st.isSymbolicLink()) continue;
			const shown = asked.slice(0, index + 1).join("/");
			if (
				this.options.links === "none" ||
				(index === 0 && this.options.solid?.includes(segment))
			) {
				this.refuse("link-forbidden", path, { link: shown });
			}
			const led = ledBy(current);
			if ("refused" in led) {
				this.refuse(led.refused, path, { link: shown, target: led.target });
			}
			const { target } = led;
			if (outsideOf(rootReal, target)) {
				this.refuse("link-leaves", path, { link: shown, target });
			}
			if (led.stops) return;
			const rest = relative(rootReal, target);
			this.allowed(
				[...(rest === "" ? [] : rest.split(sep)), ...asked.slice(index + 1)],
				path,
			);
			current = target;
		}
	}

	// ---- changing --------------------------------------------------------

	/** Make the folder and every missing folder above it. */
	async mkdir(path: string, opts: { mode?: number } = {}): Promise<void> {
		await this.within(
			path,
			{ followLast: true, create: true },
			async (found) => {
				if (found.name === null) return;
				const target = at(found.dir, found.name);
				try {
					await mkdir(target, { mode: opts.mode });
				} catch (e) {
					if (errno(e) !== "EEXIST") throw e;
					const st = await lstat(target);
					if (st.isSymbolicLink()) this.refuse("changed", path);
					if (!st.isDirectory()) throw e;
				}
			},
		);
	}

	/** Replace a file in one step: temp file, fsync, rename, fsync of the folder. */
	async writeAtomic(
		path: string,
		data: string | Uint8Array,
		opts: { mode?: number; parents?: boolean } = {},
	): Promise<void> {
		await this.within(
			path,
			{ followLast: true, create: opts.parents },
			async (found) => {
				if (found.name === null) this.refuse("outside-path", path);
				const tmp = at(
					found.dir,
					`.tmp-${found.name}-${randomBytes(4).toString("hex")}`,
				);
				const handle = await open(
					tmp,
					constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | LEAF,
					opts.mode ?? 0o644,
				);
				try {
					try {
						await handle.writeFile(data);
						await handle.sync();
					} finally {
						await handle.close();
					}
					// A rename replaces the last name; it never writes through a link.
					await rename(tmp, at(found.dir, found.name));
				} catch (e) {
					await unlink(tmp).catch(() => {});
					throw e;
				}
				// Some filesystems refuse to sync a folder; the rename is still atomic.
				await found.dir.sync().catch(() => {});
			},
		);
	}

	async appendWithin(
		path: string,
		data: string | Uint8Array,
		opts: { mode?: number; parents?: boolean } = {},
	): Promise<void> {
		const handle = await this.openFile(
			path,
			constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT,
			opts,
		);
		try {
			await assertRegular(handle, path, () => this.refuse("special", path));
			await handle.writeFile(data);
		} finally {
			await handle.close();
		}
	}

	/** Remove a file, a link (never what it points at) or, `recursive`, a tree. */
	async removeWithin(
		path: string,
		opts: { recursive?: boolean; force?: boolean } = {},
	): Promise<void> {
		try {
			await this.within(path, { followLast: false }, async (found) => {
				if (found.name === null) this.refuse("outside-path", path);
				const target = at(found.dir, found.name);
				if ((await lstat(target)).isDirectory()) {
					if (!opts.recursive) {
						throw Object.assign(new Error(`${path} is a directory`), {
							code: "EISDIR",
						});
					}
					await removeTree(found.dir, found.name);
				} else {
					await unlink(target);
				}
			});
		} catch (e) {
			if (opts.force && errno(e) === "ENOENT") return;
			throw e;
		}
	}

	/** Remove the folder if it is empty. */
	async removeEmptyDir(path: string): Promise<void> {
		await this.within(path, { followLast: false }, async (found) => {
			if (found.name === null) this.refuse("outside-path", path);
			await rmdir(at(found.dir, found.name));
		});
	}

	async renameWithin(
		from: string,
		to: string,
		opts: { parents?: boolean } = {},
	): Promise<void> {
		await this.within(from, { followLast: false }, (source) =>
			this.within(
				to,
				{ followLast: false, create: opts.parents },
				async (target) => {
					if (source.name === null || target.name === null) {
						this.refuse("outside-path", from);
					}
					await rename(
						at(source.dir, source.name),
						at(target.dir, target.name),
					);
				},
			),
		);
	}
}

async function assertRegular(
	handle: FileHandle,
	path: string,
	special: () => never,
): Promise<void> {
	const st = await handle.stat();
	if (st.isDirectory()) {
		throw Object.assign(new Error(`${path} is a directory`), {
			code: "EISDIR",
		});
	}
	if (!st.isFile()) special();
}

/** Delete a tree without ever following a link in it. */
async function removeTree(parent: FileHandle, name: string): Promise<void> {
	const gone = (e: unknown) => {
		if (errno(e) !== "ENOENT") throw e;
	};
	let dir: FileHandle;
	try {
		dir = await open(at(parent, name), DIR);
	} catch (e) {
		if (isLinkErrno(e)) {
			await unlink(at(parent, name)).catch(gone);
			return;
		}
		gone(e);
		return;
	}
	try {
		const entries = await readdir(self(dir), { withFileTypes: true });
		const files = entries.filter((e) => !e.isDirectory());
		for (let i = 0; i < files.length; i += REMOVE_BATCH) {
			await Promise.all(
				files
					.slice(i, i + REMOVE_BATCH)
					.map((e) => unlink(at(dir, e.name)).catch(gone)),
			);
		}
		// One folder at a time: the open handles stay as few as the tree is deep.
		for (const e of entries) {
			if (e.isDirectory()) await removeTree(dir, e.name);
		}
	} finally {
		await quiet(dir);
	}
	await rmdir(at(parent, name)).catch(gone);
}

export class PinnedDir {
	constructor(
		private readonly owner: ConfinedDir,
		private readonly handle: FileHandle,
		/** The folder as the caller spelled it. */
		readonly path: string,
		private readonly allowed: (path: string) => void,
	) {}

	readdir(): Promise<Dirent[]> {
		return readdir(self(this.handle), { withFileTypes: true });
	}

	/** One name in this folder itself: a link is reported as a link. */
	lstat(name: string): Promise<Stats> {
		this.allowed(join(this.path, name));
		return lstat(at(this.handle, plainName(name)));
	}

	/**
	 * Read a file below this folder. A link on the way is left to the owner,
	 * which resolves it from the root under its own rules.
	 */
	async readFile(...segments: string[]): Promise<Buffer> {
		const full = join(this.path, ...segments);
		this.allowed(full);
		const opened: FileHandle[] = [];
		try {
			let dir = this.handle;
			for (const segment of segments.slice(0, -1)) {
				dir = await open(at(dir, plainName(segment)), DIR);
				opened.push(dir);
			}
			const file = await open(
				at(dir, plainName(segments[segments.length - 1] as string)),
				constants.O_RDONLY | LEAF,
			);
			opened.push(file);
			const st = await file.stat();
			if (!st.isFile()) return await this.owner.readFile(full);
			return await fsReadFile(file);
		} catch (e) {
			if (isLinkErrno(e)) return await this.owner.readFile(full);
			throw e;
		} finally {
			for (const h of opened) await quiet(h);
		}
	}

	async readText(...segments: string[]): Promise<string> {
		return (await this.readFile(...segments)).toString("utf8");
	}

	close(): Promise<void> {
		return quiet(this.handle);
	}
}

// ---------------------------------------------------------------------------
// The kinds of root
// ---------------------------------------------------------------------------

const lower = (s: string) => s.toLowerCase();

interface Pin {
	canonical: string;
	holders: number;
}

// One per process, even when a bundle holds this module twice.
const PINS = Symbol.for("mfw.board-folder-pins");
const registry = globalThis as typeof globalThis & {
	[PINS]?: Map<string, Pin>;
};

function pins(): Map<string, Pin> {
	registry[PINS] ??= new Map();
	return registry[PINS];
}

/**
 * A host that accepted a board folder pins where it really was: from then on
 * every access to that folder refuses it if it is reached any other way, for
 * example after a pull replaced a folder above it with a link. Returns the
 * release.
 */
export function pinBoardFolder(
	boardDir: string,
	canonical: string,
): () => void {
	const key = resolve(boardDir);
	const held = pins().get(key);
	pins().set(key, { canonical, holders: (held?.holders ?? 0) + 1 });
	let released = false;
	return () => {
		if (released) return;
		released = true;
		const now = pins().get(key);
		if (!now) return;
		if (now.holders <= 1) pins().delete(key);
		else pins().set(key, { ...now, holders: now.holders - 1 });
	};
}

/** A board folder: the board, its documents, attachments and templates. */
export function boardFiles(boardDir: string): ConfinedDir {
	const key = resolve(boardDir);
	return new ConfinedDir(boardDir, {
		area: "board",
		links: "inside",
		offLimits: (segments) =>
			segments.some((s) => lower(s) === ".git" || lower(s) === ".mfw"),
		pinned: () => pins().get(key)?.canonical,
	});
}

// One per process, even when a bundle holds this module twice.
const HOMES = Symbol.for("mfw.host-homes");
const declared = globalThis as unknown as { [HOMES]?: Set<string> };

function hostHomes(): Set<string> {
	declared[HOMES] ??= new Set();
	return declared[HOMES];
}

/**
 * The host's own home is the owner's folder, whatever it is called: a home
 * named `.mfw`, kept elsewhere through the owner's own link, is not a
 * repository's state.
 */
export function declareHostHome(home: string): void {
	hostHomes().add(resolve(home));
}

/**
 * Whether a folder named `.mfw` is the owner's own: a declared home, or
 * `~/.mfw`, mfw's default home, when the declared home is kept inside it.
 */
function ownersFolder(folder: string): boolean {
	const homes = hostHomes();
	if (homes.has(folder)) return true;
	if (folder !== join(homedir(), ".mfw")) return false;
	return [...homes].some((home) => home.startsWith(`${folder}${sep}`));
}

/** Where the innermost `.mfw` that belongs to a repository is in `parts`, or -1. */
function repositoryState(parts: readonly string[]): number {
	const at = parts.lastIndexOf(".mfw");
	return at > 0 && !ownersFolder(parts.slice(0, at + 1).join(sep)) ? at : -1;
}

/**
 * The folder below which mfw's own state may hold no link: for anything under a
 * repository's `.mfw/`, the folder that `.mfw/` is in; otherwise the folder
 * itself.
 */
function stateTrustRoot(dir: string): string {
	const parts = resolve(dir).split(sep);
	const mfw = repositoryState(parts);
	return mfw > 0 ? parts.slice(0, mfw).join(sep) || sep : resolve(dir);
}

/**
 * mfw's own state kept under `dir` (a project's `.mfw/`, or a board folder
 * used without a server). Nothing in it may be a link: a repository can commit
 * one, and a pull will put it in place of an ignored folder.
 */
export function stateFiles(dir: string): ConfinedDir {
	const root = stateTrustRoot(dir);
	return new ConfinedDir(root, {
		area: "state",
		links: "none",
		// A folder mfw was handed for its state is its to make; the repository
		// above a `.mfw/` is not (a moved repository must not be recreated).
		createRoot: root === resolve(dir) && repositoryState(root.split(sep)) < 0,
	});
}

/** The files under `.mfw/` that a repository is meant to carry. */
const COMMITTED_STATE = new Set([
	"triggers",
	"lifetime",
	"AGENTS.md",
	"config.yaml",
]);

/** Files a repository carries outside the board: `.mfw/` definitions, docs. */
export function repoFiles(repoRoot: string): ConfinedDir {
	return new ConfinedDir(repoRoot, {
		area: "repository",
		links: "inside",
		solid: [".mfw"],
		offLimits: (segments) =>
			segments.some((s) => lower(s) === ".git") ||
			(segments[0] === ".mfw" &&
				segments[1] !== undefined &&
				!COMMITTED_STATE.has(segments[1])),
	});
}

/** A working tree: whatever is in it, as long as it stays in it. */
export function treeFiles(root: string): ConfinedDir {
	return new ConfinedDir(root, {
		area: "tree",
		links: "inside",
	});
}
