/**
 * Bun reads `.env` files and `bunfig.toml` from the folder it is started in,
 * before the first line of the script it runs: a `preload` there is code that
 * runs, and a `.env` there sets any variable the program reads. A command line
 * tool is started in whatever folder its user is in, which may hold a
 * repository somebody else wrote, and the server starts bun in folders agents
 * write. So every such start carries these flags. A compiled mfw is built to
 * read neither (`tools/compile.ts`). Neither a parent folder's files nor a
 * `bunfig.toml` in $HOME are read when a script is run.
 *
 * Imported by the drivers and bridges: node builtins only.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";

export const BUN_NO_AUTOLOAD = ["--config=/dev/null", "--no-env-file"] as const;

/** What bun may read from its start folder without them; which `.env.*` depends on `NODE_ENV`. */
const AUTOLOADED = [
	"bunfig.toml",
	".env",
	".env.local",
	".env.development",
	".env.development.local",
	".env.production",
	".env.production.local",
	".env.test",
	".env.test.local",
] as const;

interface BunStart {
	/** `process.execArgv`: bun's own flags, never the script's arguments. */
	execArgv: readonly string[];
	cwd: string;
	/** A compiled mfw reads nothing, flags or not. */
	compiled: boolean;
}

interface UnflaggedStart {
	/** The folder holds something bun reads: the command must stop. */
	refuse: boolean;
	message: string;
}

const shellWord = (path: string): string =>
	/^[A-Za-z0-9._/+@-]+$/.test(path)
		? path
		: `'${path.replaceAll("'", `'\\''`)}'`;

/**
 * What a command run from source says when bun was started without the flags,
 * or null when it was started with them. Where the folder holds something bun
 * reads, it must not go on: a `.env` there may already have changed what it
 * would act on. It cannot undo a `preload`, which has run by now.
 *
 * `script` is mfw's own entry file. Nothing of the folder is in the message but
 * names from the fixed list above.
 */
export function unflaggedStart(
	name: "mfw" | "mfw-board",
	script: string,
	start: BunStart,
): UnflaggedStart | null {
	if (start.compiled) return null;
	if (BUN_NO_AUTOLOAD.every((flag) => start.execArgv.includes(flag))) {
		return null;
	}
	const flags = BUN_NO_AUTOLOAD.join(" ");
	const launcher =
		name === "mfw-board"
			? ` If you start it by an \`mfw-board\` launcher, that launcher is old: rewrite it once with \`${shellWord(script)} shim install\`.`
			: "";
	const fix = `Fix: start it as \`bun ${flags} ${shellWord(script)}\`, or run that file itself, whose first line has the flags.${launcher}`;
	const found = AUTOLOADED.filter((file) => existsSync(join(start.cwd, file)));
	if (found.length === 0) {
		return {
			refuse: false,
			message: `${name}: warning: started without ${flags}. In a folder that holds a .env or a bunfig.toml, bun reads it before ${name} can stop it. ${fix}`,
		};
	}
	const ran = found.includes("bunfig.toml")
		? " A bunfig.toml here may already have run code as you: read it before you run anything else in this folder."
		: "";
	return {
		refuse: true,
		message: `${name}: refusing to run. It was started without ${flags}, and this folder holds files that bun reads before ${name} can stop it, which can point ${name} at other files than you meant: ${found.join(", ")}.${ran}\n${fix}`,
	};
}
