import { isUtf8 } from "node:buffer";
import { git, gitRaw, hostGitCommand } from "./git.ts";
import { quarantineRef } from "./host-git/fetch.ts";
import { showName } from "./lead/quote-data.ts";

/**
 * A finished run's change, read where it can be trusted: the project's own
 * repository, from the commit the host imported out of the run's clone
 * (`refs/mfw/quarantine/<runId>`). The run has no branch in that repository, and
 * the host never runs git in its workspace.
 *
 * Every read here answers in full or throws `ChangeUnreadableError`. There is no
 * empty fallback: an empty list means the run changed nothing.
 */

/** Why a run's change cannot be shown or judged. The words are each surface's own. */
export type UnreadableWhy =
	/** The run never recorded the commit it started from. */
	| "no_base"
	/** No imported result: never imported, refused, or discarded since. */
	| "not_imported"
	/** The repository did not give a whole answer. */
	| "unreadable";

export class ChangeUnreadableError extends Error {
	constructor(
		readonly why: UnreadableWhy,
		detail: string,
	) {
		super(`the run's change could not be read: ${detail}`);
		this.name = "ChangeUnreadableError";
	}
}

const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const READ_TIMEOUT_MS = 30_000;
/** A full listing past this is refused rather than half read. */
const LIST_CAP_BYTES = 16 * 1024 * 1024;

const broken = (what: string): never => {
	throw new ChangeUnreadableError("unreadable", what);
};

/** Run one read in the project repository; anything but a whole answer throws. */
export async function readWhole(
	projectRoot: string,
	args: string[],
	opts: { maxOutputBytes?: number; input?: string } = {},
): Promise<string> {
	const r = await gitRaw(args, projectRoot, {
		timeoutMs: READ_TIMEOUT_MS,
		maxOutputBytes: opts.maxOutputBytes ?? LIST_CAP_BYTES,
		...(opts.input !== undefined ? { input: opts.input } : {}),
		// Cut and failed are both refused here, with this module's own error.
		partial: true,
	});
	if (!r.ok || r.truncated) {
		broken(
			`git ${args.join(" ").slice(0, 80)} ${
				r.ok
					? "answered with more than fits"
					: `failed: ${r.stderr.trim().slice(-300)}`
			}`,
		);
	}
	return r.stdout;
}

/**
 * Like `readWhole`, for output that need not be text: the bytes as git wrote
 * them, none decoded, replaced or trimmed.
 */
export async function readBytes(
	projectRoot: string,
	args: string[],
	maxBytes: number,
): Promise<Buffer> {
	const command = await hostGitCommand(args, projectRoot, {
		GIT_OPTIONAL_LOCKS: "0",
		GIT_TERMINAL_PROMPT: "0",
		LC_ALL: "C",
	}).catch((e) => broken(String(e)));
	const proc = Bun.spawn(command.argv, {
		cwd: projectRoot,
		env: command.env,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "ignore",
	});
	const timer = setTimeout(() => proc.kill(), READ_TIMEOUT_MS);
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		const reader = proc.stdout.getReader();
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > maxBytes) {
				proc.kill();
				broken(`git ${args[0]} answered with more than fits`);
			}
			chunks.push(value);
		}
		await proc.exited;
	} finally {
		clearTimeout(timer);
	}
	if (proc.exitCode !== 0) broken(`git ${args[0]} failed (${proc.exitCode})`);
	return Buffer.concat(chunks);
}

/**
 * The commit the run's imported work is at now. Later reads take this commit,
 * not the ref, so everything they show is one state of the work.
 */
export async function runResultCommit(
	projectRoot: string,
	runId: string,
): Promise<string> {
	const ref = quarantineRef(runId);
	const r = await git(
		["rev-parse", "--verify", "-q", `${ref}^{commit}`],
		projectRoot,
	);
	if (r.exitCode === 0 && COMMIT_ID.test(r.stdout)) return r.stdout;
	// `-q` exits 1, and says nothing, for a name that does not exist.
	if (r.exitCode === 1) {
		throw new ChangeUnreadableError("not_imported", `${ref} does not exist`);
	}
	throw new ChangeUnreadableError(
		"unreadable",
		`${ref} cannot be resolved: ${r.stderr.slice(-300)}`,
	);
}

/** A path as git recorded it: bytes, which need not be text. */
export interface GitName {
	/** Hex of the exact bytes: the one thing that tells every path apart. */
	key: string;
	/** For people: nothing hidden, and no two paths shown alike. */
	shown: string;
	/** As text, for matching patterns; bytes that are not text are lost here. */
	text: string;
}

function gitName(bytes: Buffer): GitName {
	const shown = isUtf8(bytes)
		? showName(bytes.toString("utf8"))
		: // Not text: every byte past ASCII is written as itself. `⟨` is never
			// left in a name, so no name can imitate this.
			Array.from(bytes, (b) =>
				b < 0x80
					? showName(String.fromCharCode(b))
					: `⟨0x${b.toString(16).toUpperCase().padStart(2, "0")}⟩`,
			).join("");
	return { key: bytes.toString("hex"), shown, text: bytes.toString("utf8") };
}

const ESCAPES: Record<string, number> = {
	a: 7,
	b: 8,
	t: 9,
	n: 10,
	v: 11,
	f: 12,
	r: 13,
	'"': 34,
	"\\": 92,
};

/** The bytes of a path field as git prints it with `core.quotepath` on. */
function unquotedPath(field: string): Buffer {
	if (!field.startsWith('"')) return Buffer.from(field, "latin1");
	if (!field.endsWith('"') || field.length < 2) broken("a path did not parse");
	const out: number[] = [];
	for (let i = 1; i < field.length - 1; i++) {
		const ch = field[i] as string;
		if (ch !== "\\") {
			out.push(ch.charCodeAt(0));
			continue;
		}
		const octal = /^[0-3][0-7]{2}/.exec(field.slice(i + 1, i + 4))?.[0];
		if (octal) {
			out.push(Number.parseInt(octal, 8));
			i += 3;
			continue;
		}
		const escaped = ESCAPES[field[++i] ?? ""];
		if (escaped === undefined) broken("a path did not parse");
		out.push(escaped as number);
	}
	return Buffer.from(out);
}

export interface ChangedEntry {
	/** Git's status letter, with a score for a rename or copy. */
	code: string;
	oldPath: GitName;
	newPath: GitName;
	oldMode: string;
	newMode: string;
	oldOid: string;
	newOid: string;
}

/** No diff driver or text converter runs on what an agent wrote. */
export const PLAIN_DIFF = ["--no-ext-diff", "--no-textconv"] as const;

/**
 * One listing of `base`..`commit`, a line a file. With `core.quotepath` on, git
 * prints every path in ASCII, quoting any byte that is not, so the exact name
 * comes through and a line break in one cannot end the line.
 */
async function listing(
	projectRoot: string,
	base: string,
	commit: string,
	format: string[],
): Promise<string[]> {
	const out = await readWhole(projectRoot, [
		"-c",
		"core.quotepath=true",
		"diff",
		...PLAIN_DIFF,
		...format,
		"-M",
		base,
		commit,
		"--",
	]);
	if (out !== "" && !out.endsWith("\n")) broken("a listing did not end");
	return out.split("\n").slice(0, -1);
}

/** Every path `commit` changes against `base`, renames paired, read in full. */
export async function changedEntries(
	projectRoot: string,
	base: string,
	commit: string,
): Promise<ChangedEntry[]> {
	if (!COMMIT_ID.test(base) || !COMMIT_ID.test(commit)) {
		broken("a change is read between two full commit ids");
	}
	const lines = await listing(projectRoot, base, commit, [
		"--raw",
		"--no-abbrev",
	]);
	return lines.map((line) => {
		const [meta = "", first, second, ...extra] = line.split("\t");
		const m = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([A-Z]\d*)$/.exec(
			meta,
		);
		const moved = /^[RC]/.test(m?.[5] ?? "");
		if (
			!m ||
			first === undefined ||
			moved !== (second !== undefined) ||
			extra.length > 0
		) {
			broken("the list of changed files did not parse");
		}
		const [, oldMode, newMode, oldOid, newOid, code] = m as unknown as [
			string,
			string,
			string,
			string,
			string,
			string,
		];
		const oldPath = gitName(unquotedPath(first as string));
		return {
			code,
			oldPath,
			newPath: moved ? gitName(unquotedPath(second as string)) : oldPath,
			oldMode,
			newMode,
			oldOid,
			newOid,
		};
	});
}

/** Lines added and removed per file, in the order of `changedEntries`; null where git sees no text. */
export async function changedLineCounts(
	projectRoot: string,
	base: string,
	commit: string,
): Promise<({ added: number; removed: number } | null)[]> {
	const lines = await listing(projectRoot, base, commit, ["--numstat"]);
	return lines.map((line) => {
		const m = /^(-|\d+)\t(-|\d+)\t/.exec(line);
		if (!m) broken("the line counts did not parse");
		const [, added, removed] = m as unknown as [string, string, string];
		return added === "-"
			? null
			: { added: Number(added), removed: Number(removed) };
	});
}

export const GITLINK = "160000";
export const isAbsent = (oid: string): boolean => /^0+$/.test(oid);

/**
 * The size of every blob named, each of which must be in the repository: a
 * change with content that is nowhere cannot be shown.
 */
export async function blobSizes(
	projectRoot: string,
	oids: readonly string[],
): Promise<Map<string, number>> {
	const wanted = [...new Set(oids)];
	const sizes = new Map<string, number>();
	if (wanted.length === 0) return sizes;
	const out = await readWhole(projectRoot, ["cat-file", "--batch-check"], {
		input: `${wanted.join("\n")}\n`,
	});
	for (const line of out.split("\n")) {
		const m = /^([0-9a-f]+) blob (\d+)$/.exec(line);
		if (m) sizes.set(m[1] as string, Number(m[2]));
	}
	const missing = wanted.find((oid) => !sizes.has(oid));
	if (missing) broken(`blob ${missing} cannot be read`);
	return sizes;
}

/** A blob's bytes, all of them. */
export async function blobBytes(
	projectRoot: string,
	oid: string,
	size: number,
): Promise<Buffer> {
	const bytes = await readBytes(projectRoot, ["cat-file", "blob", oid], size);
	if (bytes.byteLength !== size) broken(`blob ${oid} was read short`);
	return bytes;
}

/**
 * Bytes as text for a person. Whole when they are UTF-8; otherwise, line by
 * line, a line that is not keeps its ASCII and has every other byte written as
 * `⟨0xNN⟩`, so nothing turns into one replacement mark.
 */
export function decodedText(bytes: Buffer): string {
	if (isUtf8(bytes)) return bytes.toString("utf8");
	const out: string[] = [];
	let start = 0;
	for (let i = 0; i <= bytes.length; i++) {
		if (i < bytes.length && bytes[i] !== 0x0a) continue;
		const line = bytes.subarray(start, i);
		out.push(
			isUtf8(line)
				? line.toString("utf8")
				: Array.from(line, (b) =>
						b < 0x80
							? String.fromCharCode(b)
							: `⟨0x${b.toString(16).toUpperCase().padStart(2, "0")}⟩`,
					).join(""),
		);
		start = i + 1;
	}
	return out.join("\n");
}
