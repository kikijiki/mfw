/**
 * Changing an agent template (docs/agent-config.md, "Updating the template").
 *
 * Every later run is instructed by the template and runs what is in it, so a
 * change is first made somewhere else, copied into a snapshot only the host
 * writes, shown to the owner entry by entry with hashes, and applied from that
 * same snapshot once the owner agrees. Only plain files and directories are
 * taken: a link or a special file is named and left out.
 */

import { createHash } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { type FleetCli, fleetLayout } from "./fleet-config.ts";
import { at, listNames, nameText, withDir } from "./pinned-fs.ts";

const MAX_ENTRIES = 50_000;
const MAX_FILE_BYTES = 256 * 1024 * 1024;
const MAX_TOTAL_BYTES = 1024 * 1024 * 1024;
const MAX_DEPTH = 24;

/**
 * The top-level names a template update may change: what runs are given from
 * the template. `.claude.json` is not one: only `agents login` writes the
 * account it names, and the update signs in separately.
 */
export function templateEntryNames(cli: FleetCli): string[] {
	const layout = fleetLayout(cli);
	return [
		...layout.readOnly.map((e) => e.path),
		...layout.perRun
			.filter((e) => e.from === "template" && !e.path.includes("/"))
			.map((e) => e.path),
	].sort();
}

interface TemplateFile {
	sha256: string;
	executable: boolean;
	/** The first bytes are `#!`. */
	script: boolean;
}

interface TemplateScan {
	/** By path relative to the template. */
	files: Map<string, TemplateFile>;
	dirs: Set<string>;
	/** Paths that were left out, with why. */
	skipped: { path: string; why: string }[];
}

class TemplateTooLargeError extends Error {}

/**
 * A path as the owner is shown it before agreeing: whole, and in printable
 * ASCII, with everything else written as its escape. Two names that look alike
 * (a zero-width or look-alike character) then read differently, and no name can
 * move the cursor or hide a part of itself.
 */
export const shownPath = (path: string): string =>
	JSON.stringify(path).replace(
		/[^\x20-\x7e]/gu,
		(c) => `\\u{${(c.codePointAt(0) as number).toString(16)}}`,
	);

/** One line for a path that an update leaves out or would remove unread. */
export const skippedLine = (s: { path: string; why: string }): string =>
	`${shownPath(s.path)}: ${s.why}`;

/** Everything a scan saw, to tell whether a tree is still the one listed. */
export function scanDigest(scan: TemplateScan): string {
	const files = [...scan.files]
		.sort(([a], [b]) => (a < b ? -1 : 1))
		.map(([path, f]) => [path, f.sha256, f.executable]);
	const skipped = scan.skipped.map((s) => [s.path, s.why]).sort();
	return JSON.stringify([files, [...scan.dirs].sort(), skipped]);
}

/**
 * Walk the named entries of `root`, hashing every plain file, and copy them to
 * `into` when given. Each name is opened inside its open directory, without
 * following a link.
 */
export function scanTemplate(
	root: string,
	names: readonly string[],
	into?: string,
): TemplateScan {
	const scan: TemplateScan = { files: new Map(), dirs: new Set(), skipped: [] };
	const skip = (path: string, why: string) => scan.skipped.push({ path, why });
	let entries = 0;
	let bytes = 0;
	const visit = (
		dirFd: number,
		raw: Buffer,
		rel: string,
		depth: number,
	): void => {
		if (++entries > MAX_ENTRIES || depth > MAX_DEPTH) {
			throw new TemplateTooLargeError("too many entries to show");
		}
		let fd: number;
		try {
			fd = openSync(
				at(dirFd, raw),
				constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
			);
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code;
			if (code === "ENOENT") return;
			skip(rel, code === "ELOOP" ? "is a link" : "cannot be opened");
			return;
		}
		try {
			const st = fstatSync(fd);
			if (st.isDirectory()) {
				scan.dirs.add(rel);
				if (into) mkdirSync(join(into, rel), { recursive: true, mode: 0o700 });
				for (const child of listNames(fd)) {
					const name = nameText(child);
					if (name === null) {
						skip(
							`${rel}/bytes ${child.toString("hex")}`,
							"is a name that is not valid text",
						);
						continue;
					}
					visit(fd, child, `${rel}/${name}`, depth + 1);
				}
				return;
			}
			if (!st.isFile()) {
				skip(rel, "is not a file or directory");
				return;
			}
			bytes += st.size;
			if (st.size > MAX_FILE_BYTES || bytes > MAX_TOTAL_BYTES) {
				throw new TemplateTooLargeError("too much data to take");
			}
			const content = readFileSync(fd);
			const executable = (st.mode & 0o111) !== 0;
			scan.files.set(rel, {
				sha256: createHash("sha256").update(content).digest("hex"),
				executable,
				script: content.subarray(0, 2).toString("latin1") === "#!",
			});
			if (into) {
				mkdirSync(dirname(join(into, rel)), { recursive: true, mode: 0o700 });
				writeFileSync(join(into, rel), content, {
					mode: executable ? 0o700 : 0o600,
					flag: "wx",
				});
			}
		} finally {
			closeSync(fd);
		}
	};
	withDir(root, (fd) => {
		for (const name of names) visit(fd, Buffer.from(name), name, 0);
	});
	return scan;
}

interface TemplateChange {
	kind: "added" | "changed" | "removed";
	path: string;
	before?: TemplateFile;
	after?: TemplateFile;
}

export function diffTemplate(
	before: TemplateScan,
	after: TemplateScan,
): TemplateChange[] {
	const paths = [
		...new Set([...before.files.keys(), ...after.files.keys()]),
	].sort();
	const out: TemplateChange[] = [];
	for (const path of paths) {
		const a = before.files.get(path);
		const b = after.files.get(path);
		if (!a) out.push({ kind: "added", path, after: b });
		else if (!b) out.push({ kind: "removed", path, before: a });
		else if (a.sha256 !== b.sha256 || a.executable !== b.executable) {
			out.push({ kind: "changed", path, before: a, after: b });
		}
	}
	return out;
}

/** Files that hold, or point at, commands a CLI runs. */
const RUNS_BY_NAME = new Set([
	".env",
	".mcp.json",
	"config.toml",
	"environments.toml",
	"hooks.json",
	"managed_config.toml",
	"plugin.json",
	"settings.json",
	"settings.local.json",
]);
const RUNS_BY_SUFFIX =
	/\.(bash|cjs|exe|fish|js|mjs|node|pl|ps1|py|rb|sh|so|ts|wasm|zsh)$/i;

/** Whether the new content of a change is something that can be executed. */
export function runsCode(change: TemplateChange): boolean {
	const file = change.after ?? change.before;
	const parts = change.path.split("/");
	const base = parts.at(-1) as string;
	return (
		file?.executable === true ||
		file?.script === true ||
		RUNS_BY_NAME.has(base) ||
		RUNS_BY_SUFFIX.test(base) ||
		parts.slice(0, -1).includes("hooks")
	);
}

const short = (f: TemplateFile | undefined) =>
	`${f?.sha256.slice(0, 16)}${f?.executable ? " +x" : ""}`;

export function changeLine(change: TemplateChange): string {
	const hashes =
		change.kind === "changed"
			? `${short(change.before)} -> ${short(change.after)}`
			: short(change.after ?? change.before);
	const mark = runsCode(change) ? "  [CAN RUN CODE]" : "";
	return `  ${change.kind.padEnd(7)} ${shownPath(change.path)}  sha256 ${hashes}${mark}`;
}

const exists = (path: string) => {
	try {
		lstatSync(path);
		return true;
	} catch {
		return false;
	}
};

/**
 * Put the changed top-level entries of `snapshot` into the template. An entry
 * that is replaced is moved to `trash`, not deleted: a running agent may have
 * it mounted.
 */
export function applyTemplate(
	snapshot: string,
	template: string,
	trash: string,
	changes: readonly TemplateChange[],
): void {
	mkdirSync(trash, { recursive: true, mode: 0o700 });
	const tops = new Set(changes.map((c) => c.path.split("/")[0] as string));
	for (const name of tops) {
		const target = join(template, name);
		if (exists(target)) renameSync(target, join(trash, name));
		const source = join(snapshot, name);
		if (exists(source)) renameSync(source, target);
	}
}
