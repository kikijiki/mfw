/** Small real boards and git repositories for the folder and root tests. */

import { expect } from "bun:test";
import { put, temp } from "../../../board-core/test/support/outside.ts";

export const doc = (id: string, title = "t") =>
	`---\nmfw: 1\nid: ${id}\nrev: 1\ntitle: ${title}\n---\n\nbody\n`;

export const BOARD_YAML = `mfw: 1
types:
  task:
    layout: directory
    dir: tasks
    primary: task.md
    id: { strategy: own-sequence, key: TK }
    fields:
      title: {}
      status: { values: [todo, doing, done], default: todo }
`;

export function git(cwd: string, ...args: string[]): void {
	const r = Bun.spawnSync(
		["git", "-c", "user.email=t@t", "-c", "user.name=t", ...args],
		{ cwd },
	);
	expect([args.join(" "), r.exitCode, r.stderr.toString()]).toEqual([
		args.join(" "),
		0,
		r.stderr.toString(),
	]);
}

/** A new repository with one commit, in a temp folder of its own. */
export async function gitRepo(): Promise<string> {
	const root = await temp("mfw-repo-");
	git(root, "init", "-q", "-b", "main", ".");
	await put(root, { "README.md": "# repository\n" });
	git(root, "add", "README.md");
	git(root, "commit", "-qm", "init");
	return root;
}
