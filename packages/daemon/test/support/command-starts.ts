/**
 * Finds where a source file starts bun, or git, by reading its text as tokens:
 * array literals and spawn calls whose command is bun or git, objects with a
 * `command` of bun, shell text held in a string, and a script's first line.
 * For `bun-start-scan.test.ts`, which says what this misses.
 */

import { BUN_NO_AUTOLOAD } from "../../../core/src/bun-start.ts";

export interface Token {
	kind: "string" | "template" | "name" | "punct" | "other";
	/** A string's or template's content; anything else as written. */
	text: string;
	line: number;
}

/** What may stand before a `/` that begins a regular expression, not a division. */
const BEFORE_REGEX = new Set("(,=:[!&|?{};+-*%<>~^".split(""));

export function tokens(source: string): Token[] {
	const out: Token[] = [];
	let line = 1;
	let i = 0;
	const push = (kind: Token["kind"], text: string, at: number) => {
		out.push({ kind, text, line: at });
	};
	const lines = (text: string) => text.split("\n").length - 1;
	/** The index after the quote or backtick that closes the one at `from`. */
	const closing = (from: number): number => {
		const quote = source[from];
		let at = from + 1;
		let depth = 0;
		while (at < source.length) {
			const ch = source[at] as string;
			if (ch === "\\") at += 2;
			else if (quote === "`" && depth === 0 && source.startsWith("${", at)) {
				depth = 1;
				at += 2;
			} else if (depth > 0) {
				if (ch === '"' || ch === "'" || ch === "`") at = closing(at);
				else {
					if (ch === "{") depth++;
					if (ch === "}") depth--;
					at++;
				}
			} else if (ch === quote) return at + 1;
			else at++;
		}
		return source.length;
	};
	while (i < source.length) {
		const ch = source[i] as string;
		const rest = source.slice(i, i + 2);
		if (ch === "\n") {
			line++;
			i++;
		} else if (/\s/.test(ch)) i++;
		else if (rest === "//" || (i === 0 && rest === "#!")) {
			const end = source.indexOf("\n", i);
			i = end < 0 ? source.length : end;
		} else if (rest === "/*") {
			const end = source.indexOf("*/", i + 2);
			const stop = end < 0 ? source.length : end + 2;
			line += lines(source.slice(i, stop));
			i = stop;
		} else if (ch === '"' || ch === "'" || ch === "`") {
			const end = closing(i);
			const text = source.slice(i + 1, end - 1);
			push(ch === "`" ? "template" : "string", text, line);
			line += lines(source.slice(i, end));
			i = end;
		} else if (
			ch === "/" &&
			(out.length === 0 ||
				BEFORE_REGEX.has(out.at(-1)?.text ?? "") ||
				out.at(-1)?.text === "return")
		) {
			let at = i + 1;
			let inClass = false;
			while (at < source.length && source[at] !== "\n") {
				if (source[at] === "\\") at++;
				else if (source[at] === "[") inClass = true;
				else if (source[at] === "]") inClass = false;
				else if (source[at] === "/" && !inClass) break;
				at++;
			}
			push("other", source.slice(i, at + 1), line);
			i = at + 1;
		} else if (/[A-Za-z_$]/.test(ch)) {
			const word = /^[A-Za-z_$][\w$]*/.exec(
				source.slice(i, i + 200),
			) as RegExpExecArray;
			push("name", word[0], line);
			i += word[0].length;
		} else if (source.startsWith("...", i)) {
			push("punct", "...", line);
			i += 3;
		} else {
			push("punct", ch, line);
			i++;
		}
	}
	return out;
}

/** The comma-separated parts between the bracket at `from` and its partner. */
function parts(all: Token[], from: number): { items: Token[][]; end: number } {
	const items: Token[][] = [[]];
	let depth = 0;
	for (let i = from + 1; i < all.length; i++) {
		const t = all[i] as Token;
		if (t.kind === "punct" && "([{".includes(t.text)) depth++;
		if (t.kind === "punct" && ")]}".includes(t.text)) {
			if (depth === 0) {
				return { items: items.filter((p) => p.length > 0), end: i };
			}
			depth--;
		}
		if (depth === 0 && t.kind === "punct" && t.text === ",") items.push([]);
		else items.at(-1)?.push(t);
	}
	return { items: items.filter((p) => p.length > 0), end: all.length };
}

/** A part as written, strings quoted, with no spaces. */
const written = (part: Token[]): string =>
	part
		.map((t) =>
			t.kind === "string" || t.kind === "template" ? `"${t.text}"` : t.text,
		)
		.join("");

const BUN_NAMES =
	/^(?:process\.execPath|(?:[\w$]+(?:\??\.|\.))*(?:bun|bunBin|bunPath)|this\.bun\(\w+\)|(?:tool|pinnedTool)\("bun"\))$/;

/** Whether a part names bun as a program. */
function namesBun(part: Token[]): boolean {
	const text = written(part).replace(/\)asstring$|asstring$/, "");
	if (text === '"bun"' || text.endsWith('??"bun"')) return true;
	return BUN_NAMES.test(text);
}

/** What may follow bun in a command; a list of tool names goes on otherwise. */
function isArgument(part: Token[] | undefined): boolean {
	if (!part) return false;
	const first = part[0] as Token;
	if (part.length === 1 && first.kind === "string") {
		return /^(?:run|x|install|test|build|exec|-.*)$/.test(first.text);
	}
	return true;
}

function carriesFlags(items: Token[][]): boolean {
	const texts = items.map(written);
	return (
		texts.some((t) => /^\.\.\.(?:HOST_BUN_FLAGS|BUN_NO_AUTOLOAD)$/.test(t)) ||
		BUN_NO_AUTOLOAD.every((flag) => texts.includes(`"${flag}"`))
	);
}

const SPAWNS = new Set([
	"spawn",
	"spawnSync",
	"execFile",
	"execFileSync",
	"execFileP",
	"fork",
	"exec",
	"execSync",
]);

export interface Start {
	line: number;
	what: string;
}

/**
 * A bun command at the start of a shell line, or after `;`, `&&`, `|` or
 * `exec`. A command a message quotes in backticks is none of those.
 */
const SHELL_BUN =
	/(?:^|\n|;|&&|\|\||\||\bexec )[ \t]*bun[ \t]+(?!--config=\/dev\/null --no-env-file\b|\$\{(?:Bun\.version|BUN_NO_AUTOLOAD|HOST_BUN_FLAGS)\b)(?:run\b|x\b|install\b|-|\$|'|"|\\")/;

/**
 * A command and its arguments as an object, as an MCP config takes them: its
 * `args` must be an array written here that holds the flags.
 */
function unflaggedCommandObject(entries: Token[][]): boolean {
	const value = (key: string) =>
		entries.find((e) => e[0]?.text === key && e[1]?.text === ":")?.slice(2);
	const command = value("command");
	if (!command || !namesBun(command)) return false;
	const args = value("args");
	return !(args?.[0]?.text === "[" && carriesFlags(parts(args, 0).items));
}

/** Every start of bun without the flags. */
export function unflaggedBunStarts(source: string): Start[] {
	const all = tokens(source);
	const found: Start[] = [];
	for (let i = 0; i < all.length; i++) {
		const t = all[i] as Token;
		if (t.kind === "string" || t.kind === "template") {
			// As the program would hold it: an escaped newline starts a line.
			if (SHELL_BUN.test(t.text.replaceAll("\\n", "\n"))) {
				found.push({ line: t.line, what: "shell text" });
			}
			continue;
		}
		if (t.kind === "punct" && t.text === "{") {
			if (unflaggedCommandObject(parts(all, i).items)) {
				found.push({ line: t.line, what: "{ command: bun, args }" });
			}
			continue;
		}
		if (t.kind === "punct" && t.text === "[") {
			const { items } = parts(all, i);
			for (let at = 0; at < items.length; at++) {
				const item = items[at] as Token[];
				if (!namesBun(item) || !isArgument(items[at + 1])) continue;
				if (!carriesFlags(items.slice(at + 1))) {
					found.push({ line: t.line, what: `[${written(item)}, …]` });
				}
				break;
			}
			continue;
		}
		if (t.kind === "name" && SPAWNS.has(t.text) && all[i + 1]?.text === "(") {
			const { items } = parts(all, i + 1);
			const [command, args] = items;
			if (command && namesBun(command) && args) {
				const flagged =
					args[0]?.text === "[" && carriesFlags(parts(args, 0).items);
				if (!flagged) {
					found.push({
						line: t.line,
						what: `${t.text}(${written(command)}, …)`,
					});
				}
			}
		}
	}
	return found;
}

/** How a part of a command names the git program. */
const GIT_NAMES =
	/^(?:"git"|git|gitBin|gitPath|(?:this|opts|env)\??\.gitBin|(?:opts|env)\.git(?:Bin)?\?\?"git"|requireHostTool\("git"\))$/;

/**
 * What keeps git from taking a folder that ordinary files make a repository: the
 * setting itself, or a shared prefix that holds it (`bun-start-scan.test.ts`
 * holds each of these prefixes to that).
 */
const PROTECTS =
	/^\.\.\.(?:NO_IMPLICIT_BARE|HOST_GIT_OVERRIDES|QUIET_GIT|LANDING_OVERRIDES|(?:this\.(?:host\.)?|host\.)configArgs\(.*\))$/;

/**
 * Every git command, wherever git stands in it, with no protection after git:
 * in a command written as an array, or handed to a spawn.
 */
export function unprotectedGitStarts(source: string): Start[] {
	const all = tokens(source);
	const found: Start[] = [];
	const protects = (items: Token[][]) =>
		items.some((p) => PROTECTS.test(written(p)));
	const namesGit = (part: Token[]) => GIT_NAMES.test(written(part));
	for (let i = 0; i < all.length; i++) {
		const t = all[i] as Token;
		if (t.kind === "name" && SPAWNS.has(t.text) && all[i + 1]?.text === "(") {
			// `spawn("git", [...])`; the array form is judged as an array.
			const [command, args] = parts(all, i + 1).items;
			if (command && namesGit(command) && command[0]?.text !== "[") {
				const given =
					args?.[0]?.text === "[" ? parts(args, 0).items : undefined;
				if (!given || !protects(given)) {
					found.push({
						line: t.line,
						what: `${t.text}(${written(command)}, …)`,
					});
				}
			}
		}
		if (t.kind === "punct" && t.text === "[") {
			const { items } = parts(all, i);
			const at = items.findIndex(namesGit);
			const next = items[at + 1];
			// A plain name after git is a list of tools, not git's first argument.
			if (at < 0 || !next || (next.length === 1 && next[0]?.kind === "name")) {
				continue;
			}
			if (!protects(items.slice(at + 1))) {
				found.push({
					line: t.line,
					what: `[${written(items[at] as Token[])}, …]`,
				});
			}
		}
	}
	return found;
}

/**
 * Every git command that does not start with `...QUIET_GIT`, and every spawn of
 * git whose options do not give it `quietGitEnv()`.
 */
export function unquietGitStarts(source: string): Start[] {
	const all = tokens(source);
	const found: Start[] = [];
	const quiet = (items: Token[][]) =>
		items.some((p) => written(p) === "...QUIET_GIT");
	const namesGit = (part: Token[]) =>
		written(part) === '"git"' || written(part) === 'opts.git??"git"';
	/** A command array that begins with git. */
	const gitArray = (items: Token[][]) => {
		const first = items[0];
		return (
			first !== undefined &&
			(namesGit(first) || written(first) === "git") &&
			items.length > 1 &&
			items[1]?.[0]?.kind !== "name"
		);
	};
	const quietEnv = (options: Token[] | undefined) =>
		options !== undefined && /[{,]env:quietGitEnv\(\)/.test(written(options));
	/** Command arrays judged with the spawn they are given to. */
	const spawned = new Set<number>();
	for (let i = 0; i < all.length; i++) {
		const t = all[i] as Token;
		if (t.kind === "name" && SPAWNS.has(t.text) && all[i + 1]?.text === "(") {
			const { items } = parts(all, i + 1);
			const [command, second, third] = items;
			if (command?.[0]?.text === "[") {
				// `spawn([git, …], options)`
				const argv = parts(command, 0).items;
				if (!gitArray(argv)) continue;
				spawned.add(i + 2);
				if (!quiet(argv) || !quietEnv(second)) {
					found.push({ line: t.line, what: `${t.text}([git, …])` });
				}
			} else if (command && namesGit(command)) {
				// `spawn("git", [...], options)`
				const ok =
					second?.[0]?.text === "[" &&
					quiet(parts(second, 0).items) &&
					quietEnv(third);
				if (!ok) found.push({ line: t.line, what: `${t.text}("git", …)` });
			}
		}
		if (t.kind === "punct" && t.text === "[" && !spawned.has(i)) {
			const { items } = parts(all, i);
			if (gitArray(items) && !quiet(items)) {
				found.push({
					line: t.line,
					what: `[${written(items[0] as Token[])}, …]`,
				});
			}
		}
	}
	return found;
}
