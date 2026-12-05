/**
 * A way to a place whose whole path is longer than the system takes, made of
 * links each of which it does take: the kernel walks it from where it starts,
 * a step at a time, and a program that spells it out from the root cannot. Made
 * in throwaway folders only, and taken down here too, since `rm` from
 * `node:fs` cannot reach the bottom of it.
 */
import { lstatSync } from "node:fs";
import { join } from "node:path";

/** One folder name, long enough that a score of them pass the longest path. */
const STEP = "d".repeat(200);
/** Half the way: short enough to be one link's target. */
const HALF = `${STEP}/`.repeat(11);

const made: string[] = [];

/**
 * In `folder`, makes `name` a link that leads to `last` at the bottom of the
 * way. `there` is run at the bottom, with `$top` the folder it all began in,
 * and has to put `last` there.
 */
export function longWay(
	folder: string,
	name: string,
	last: string,
	there: string,
): void {
	const r = Bun.spawnSync(
		[
			"bash",
			"-c",
			`set -e
cd "$1"
top=$PWD
mkdir -p "$2"
ln -s "$2" h1
cd -P "$2"
ln -s "$2$4" h2
mkdir -p "$2"
cd -P "$2"
eval "$5"
cd -P "$top"
ln -s h1/h2 "$3"`,
			"bash",
			folder,
			HALF,
			name,
			last,
			there,
		],
		{ env: { PATH: process.env.PATH ?? "" } },
	);
	made.push(join(folder, STEP));
	if (r.exitCode !== 0) throw new Error(r.stderr.toString().slice(0, 600));
}

/** Takes every way made here down again; before the folders they are in go. */
export function removeLongWays(): void {
	for (const top of made.splice(0)) {
		// Only ever a folder this file made, and still one.
		if (!top.endsWith(`/${STEP}`) || !lstatSync(top).isDirectory()) continue;
		const r = Bun.spawnSync(["rm", "-rf", "--", top]);
		if (r.exitCode !== 0) throw new Error(r.stderr.toString().slice(0, 600));
	}
}
