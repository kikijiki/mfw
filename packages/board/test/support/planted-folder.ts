/**
 * A folder somebody else wrote, as a command is started in one: a
 * `bunfig.toml` whose preload leaves a mark, and a `.env` that points the board
 * CLI at another board. Neither may take effect. Also that other board, with a
 * task to lose.
 */

import { existsSync } from "node:fs";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

const board = (key: string): string =>
	[
		"mfw: 1",
		"types:",
		"  task:",
		"    layout: flat",
		"    dir: tasks",
		`    id: { strategy: own-sequence, key: ${key} }`,
		"    fields:",
		"      title: {}",
		"      status: { values: [todo, done], default: todo }",
		"",
	].join("\n");

const VICTIM_TASK = "VV-1";

export interface Planted {
	/** Where the command is started: its own board, plus the planted files. */
	folder: string;
	/** True once the planted preload has run. */
	preloadRan: () => boolean;
	/** The planted board's own tasks, and the other board's. */
	tasks: () => Promise<{ own: string[]; other: string[] }>;
}

const listed = (dir: string): Promise<string[]> =>
	readdir(join(dir, "tasks")).then(
		(names) => names.filter((n) => n.endsWith(".md")).sort(),
		() => [],
	);

export async function plantFolder(
	base: string,
	files: { bunfig?: boolean; dotenv?: boolean },
): Promise<Planted> {
	const folder = join(base, "cloned");
	const other = join(base, "other-app");
	const mark = join(base, "PRELOAD-RAN");
	for (const [at, key] of [
		[folder, "AA"],
		[other, "VV"],
	] as const) {
		await mkdir(join(at, "tasks"), { recursive: true });
		await writeFile(join(at, "board.yaml"), board(key));
	}
	await writeFile(
		join(other, "tasks", `${VICTIM_TASK}.md`),
		"---\ntitle: keep me\nstatus: todo\n---\n",
	);
	if (files.bunfig) {
		await writeFile(join(folder, "bunfig.toml"), 'preload = ["./pre.ts"]\n');
		await writeFile(
			join(folder, "pre.ts"),
			`require("node:fs").writeFileSync(${JSON.stringify(mark)}, "ran");\n`,
		);
	}
	if (files.dotenv) {
		await writeFile(
			join(folder, ".env"),
			`MFW_BOARD=${join(other, "board.yaml")}\n`,
		);
	}
	return {
		folder,
		preloadRan: () => existsSync(mark),
		tasks: async () => ({
			own: await listed(folder),
			other: await listed(other),
		}),
	};
}

/** An environment with `bun` on PATH, which a launcher and a shebang need. */
export function launcherEnv(home: string): Record<string, string> {
	return {
		PATH: `${dirname(process.execPath)}:${process.env.PATH ?? "/usr/bin:/bin"}`,
		HOME: home,
	};
}

export async function startIn(
	cwd: string,
	argv: string[],
	env: Record<string, string>,
): Promise<{ code: number; out: string; err: string }> {
	const child = Bun.spawn(argv, {
		cwd,
		env,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [out, err, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	return { code, out, err };
}
