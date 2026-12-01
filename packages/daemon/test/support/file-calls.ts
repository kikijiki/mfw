/**
 * The ways a source file touches the file system without the guard, as far as
 * its text shows: what it imports from `node:fs` and how often it calls each,
 * `Bun.file` / `Bun.write`, a shell, and the two older helpers that follow
 * links on the way to a file. It does not see a function passed along without
 * being called here, a call made by a helper in a file that is not scanned, or
 * what any path holds.
 */

const FS_IMPORT =
	/import\s+(type\s+)?(\*\s+as\s+\w+|\{[^}]*\}|\w+)\s+from\s+"(?:node:)?fs(?:\/promises)?"/g;

/** Helpers that open a path themselves, by the modules they come from. */
const HELPERS: Record<string, RegExp> = {
	writeFileAtomic: /(fsatomic(?:\.ts)?|@mfw\/board-core)$/,
	readProjectFile: /safe-file\.ts$/,
};

const count = (text: string, pattern: RegExp): number =>
	[...text.matchAll(pattern)].length;

/** Calls of `name` that are not a method of something else. */
const calls = (text: string, name: string): number =>
	count(text, new RegExp(`(?<![.\\w$])${name}\\s*(?:<[^>()]*>)?\\(`, "g"));

/** `name -> how many call sites`, for every way in that `text` has. */
export function fileCalls(text: string): Record<string, number> {
	const found: Record<string, number> = {};
	const add = (name: string, n: number) => {
		found[name] = (found[name] ?? 0) + n;
	};
	const code = text.replace(/\/\*[\s\S]*?\*\/|(?<![:"'`])\/\/.*$/gm, "");
	for (const [, typeOnly, clause = ""] of code.matchAll(FS_IMPORT)) {
		if (typeOnly) continue;
		if (!clause.startsWith("{")) {
			const alias = clause.replace(/^\*\s+as\s+/, "");
			add(clause, count(code, new RegExp(`(?<![.\\w])${alias}\\.\\w+`, "g")));
			continue;
		}
		for (const part of clause.slice(1, -1).split(",")) {
			const [name = "", alias] = part.trim().split(/\s+as\s+/);
			if (!name || name.startsWith("type ") || name === "constants") continue;
			add(name, calls(code, alias ?? name));
		}
	}
	for (const [, clause = "", from = ""] of code.matchAll(
		/import\s+\{([^}]*)\}\s+from\s+"([^"]+)"/g,
	)) {
		for (const part of clause.split(",")) {
			const [name = "", alias] = part.trim().split(/\s+as\s+/);
			if (HELPERS[name]?.test(from)) add(name, calls(code, alias ?? name));
		}
	}
	const other: [string, RegExp][] = [
		["dynamic import", /(?:await\s+import|require)\(\s*"(?:node:)?fs/g],
		["Bun.file/write", /\bBun\.(?:file|write)\(/g],
		[
			"shell",
			/\bBun\.\$|import\s+\{[^}]*\$[^}]*\}\s+from\s+"bun"|\bBun\.spawn(?:Sync)?\(\s*\[\s*"(?:rm|mv|cp|ln|tee|dd|cat|sh|bash)"/g,
		],
	];
	for (const [name, pattern] of other) {
		const n = count(code, pattern);
		if (n > 0) add(name, n);
	}
	return Object.fromEntries(
		Object.entries(found).sort(([a], [b]) => a.localeCompare(b)),
	);
}
