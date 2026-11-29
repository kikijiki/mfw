/**
 * Reading the source for `ownership-guards.test.ts`: every call a pattern finds,
 * with what it is aimed at, and a digest of those so a swapped target shows as
 * much as a new call. It reads text, not types: a call made under another name
 * (an alias, a method on an object, a command line built elsewhere) is not
 * seen.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

export interface Scan {
	/** Global. A match ending in `(` is a call: its leading arguments are its target. */
	pattern: RegExp;
	/** How many leading arguments of a call are its target; all of them when absent. */
	targets?: (call: string) => number;
}

const PACKAGES = join(import.meta.dir, "..", "..", "..");
/** Where the server's code that can act on files and processes lives. */
export const SOURCE_ROOTS = ["daemon", "board-core", "core", "db", "api"];

function sources(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) return sources(path);
		return /\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name)
			? [path]
			: [];
	});
}

/** Code only: a comment naming a call is not one. */
export const codeOf = (text: string): string =>
	text
		.split("\n")
		.filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line))
		.join("\n");

/** Every source file under the roots, as `package/path` with its code. */
export const sourceFiles = (): [string, string][] =>
	SOURCE_ROOTS.flatMap((root) =>
		sources(join(PACKAGES, root, "src")).map((path): [string, string] => [
			relative(PACKAGES, path).replace("/src/", "/"),
			codeOf(readFileSync(path, "utf8")),
		]),
	);

/**
 * The arguments of the call whose `(` is at `open`, split at the top level.
 * Strings and templates are skipped over, so a bracket in one closes nothing.
 */
function argumentsAt(code: string, open: number): string[] {
	const out: string[] = [];
	let depth = 0;
	let from = open + 1;
	for (let i = open; i < code.length; i++) {
		const c = code[i] as string;
		if (c === '"' || c === "'" || c === "`") {
			for (i++; i < code.length && code[i] !== c; i++)
				if (code[i] === "\\") i++;
			continue;
		}
		if (c === "(" || c === "[" || c === "{") depth++;
		else if (c === ")" || c === "]" || c === "}") {
			depth--;
			if (depth === 0) {
				out.push(code.slice(from, i));
				break;
			}
		} else if (c === "," && depth === 1) {
			out.push(code.slice(from, i));
			from = i + 1;
		}
	}
	return out.map((a) => a.replace(/\s+/g, " ").trim()).filter(Boolean);
}

/** Each match as one line of text: the call and its target, or the line it is on. */
export function callsIn(code: string, scan: Scan): string[] {
	return [...code.matchAll(scan.pattern)].map((match) => {
		const at = match.index;
		const found = match[0];
		if (!found.endsWith("(")) {
			const start = code.lastIndexOf("\n", at) + 1;
			const end = code.indexOf("\n", at);
			return code.slice(start, end === -1 ? undefined : end).trim();
		}
		const args = argumentsAt(code, at + found.length - 1);
		const keep = scan.targets?.(found) ?? args.length;
		return `${found}${args.slice(0, keep).join(", ")})`;
	});
}

/** What one scan finds, by file: how many calls, and a digest of their targets in any order. */
export function scanned(
	files: readonly [string, string][],
	scan: Scan,
): Record<string, { calls: string[]; digest: string }> {
	const out: Record<string, { calls: string[]; digest: string }> = {};
	for (const [file, code] of files) {
		const calls = callsIn(code, scan).sort();
		if (calls.length === 0) continue;
		out[file] = {
			calls,
			digest: createHash("sha256")
				.update(calls.join("\n"))
				.digest("hex")
				.slice(0, 8),
		};
	}
	return out;
}
