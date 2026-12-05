/**
 * The files that open what a repository can shape must open it through
 * `ConfinedDir` (board-core `confined.ts`). This fails when one of them opens
 * something another way, or one more time than was read and listed: use the
 * guard instead, or, for a call that cannot read, list or change a
 * repository's content, count it below with the reason.
 *
 * What it misses: it reads text (see `support/file-calls.ts`), so a function
 * passed along without being called, or a file helper imported from elsewhere,
 * goes unseen; it does not know what a path holds; a listed call can be changed
 * to open something else while the count stays; and outside the scanned list it
 * only fails for a NEW host file that names `.mfw` and uses `node:fs`. The
 * files in `NOT_COVERED` already did, and it does not check what they do.
 */

import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileCalls } from "./support/file-calls.ts";

const ROOT = resolve(import.meta.dir, "../../..");

const REPOSITORY_FACING = [
	"packages/board-core/src/**/*.ts",
	"packages/board/src/**/*.ts",
	"packages/daemon/src/tasks/*.ts",
	"packages/daemon/src/triggers/*.ts",
	"packages/daemon/src/resources/{identity,store}.ts",
	"packages/daemon/src/brain-runtime/{turn-run,runtime}.ts",
	"packages/daemon/src/{commit-links,task-service,adrs,docs,default-board-config,board-config-edit,board-guard,board-inspect,board-layout,board-schema,definitions,lifetime,repo-view,workspace,run-registry,maintenance,project-boundaries,verifier,boot,supervisor,desk-notices,refusal-view,ownership,database-binding,project-binding}.ts",
];

/** Host files that name `.mfw`, use `node:fs` and are not scanned. */
const NOT_COVERED = new Set([
	"packages/daemon/src/agent-host.ts",
	"packages/daemon/src/containment/agent-preflight.ts",
	"packages/daemon/src/containment/dev-env-build.ts",
	"packages/daemon/src/containment/dev-env-cli.ts",
	"packages/daemon/src/containment/dev-env-resolve.ts",
	"packages/daemon/src/containment/host-caps.ts",
	"packages/daemon/src/containment/install-manifest.ts",
	"packages/daemon/src/containment/install-trust.ts",
	"packages/daemon/src/containment/oneshot-agent.ts",
	"packages/daemon/src/containment/run-dir.ts",
	"packages/daemon/src/deploy-mfw.ts",
	"packages/daemon/src/deployment-smoke.ts",
	"packages/daemon/src/doctor/live-probes.ts",
	"packages/daemon/src/host-registry.ts",
	"packages/daemon/src/kernel-lock.ts",
	"packages/daemon/src/remote-workspace.ts",
	"packages/daemon/src/ssh-execution-target.ts",
]);

/** `file -> how many call sites of each way in it may have, and why that is safe`. */
const REVIEWED: Record<string, { uses: Record<string, number>; why: string }> =
	{
		"packages/board-core/src/board-folder.ts": {
			uses: { lstat: 1, readlink: 1, realpath: 2 },
			why: "walking the way to a named board folder to judge its links; nothing is read",
		},
		"packages/board-core/src/checkout.ts": {
			uses: { lstatSync: 1, realpathSync: 1 },
			why: "git's own worktree pointers, to tell another checkout of one repository",
		},
		"packages/board-core/src/checks.ts": {
			uses: { realpathSync: 1, stat: 1 },
			why: "where a root is: nothing is read; tables and exemptions go through a guard",
		},
		"packages/board-core/src/confined.ts": {
			uses: {
				lstat: 10,
				lstatSync: 2,
				mkdir: 4,
				open: 9,
				readdir: 4,
				readFile: 2,
				readlink: 2,
				realpath: 1,
				realpathSync: 1,
				rename: 2,
				rmdir: 2,
				unlink: 4,
			},
			why: "this is the guard itself",
		},
		"packages/board-core/src/fsatomic.ts": {
			uses: { open: 2, rename: 1, unlink: 1 },
			why: "exported for the host's own files; no repository path in this library is written with it",
		},
		"packages/board-core/src/repository.ts": {
			uses: { readlinkSync: 1 },
			why: "judges the repository git named: whether its `.git` is a link (read only to show it) and whether its git directory lies in a work tree; nothing is read from it or written",
		},
		"packages/board-core/src/presence.ts": {
			uses: { lstatSync: 1, statSync: 1 },
			why: "the one answer to whether something is there, for what is audited or followed: kinds only",
		},
		"packages/board-core/src/repository-links.ts": {
			uses: {
				statSync: 1,
				lstatSync: 3,
				readdir: 3,
				readdirSync: 3,
				readlinkSync: 1,
			},
			why: "looks for links that lead out of a git directory: names, kinds and link targets only, by the bytes of the names; no file's content is read and nothing is written",
		},
		"packages/board-core/src/link-walk.ts": {
			uses: { lstatSync: 1, readlinkSync: 1, statfsSync: 1 },
			why: "follows a path's links one name at a time: kinds, link targets and whether a link lies in a procfs",
		},
		"packages/board-core/src/repository-pointer.ts": {
			uses: {
				lstatSync: 1,
				readFileSync: 1,
				readlinkSync: 1,
				statSync: 1,
			},
			why: "judges what leads git to a repository before git is run there: names and link targets of the git directory (its `hooks` too, before a `git init`), and git's own small pointer files (`.git`, a worktree's `gitdir`, alternates), size-capped; nothing is written",
		},
		"packages/board-core/src/scan.ts": {
			uses: { readdir: 1 },
			why: "names only, for a root outside a git work tree; every read goes through the guard",
		},
		"packages/board/src/commands/roots.ts": {
			uses: { statSync: 1 },
			why: "whether the folder the person typed, followed to its real path, is one",
		},
		"packages/board/src/commands/shared.ts": {
			uses: { "Bun.file/write": 1 },
			why: "--body-file, a path the person running the command typed",
		},
		"packages/board/src/commands/shim.ts": {
			uses: {
				existsSync: 1,
				lstatSync: 1,
				mkdirSync: 1,
				readFileSync: 1,
				realpathSync: 1,
				renameSync: 1,
				writeFileSync: 1,
			},
			why: "the launcher in the user's own bin folder",
		},
		"packages/board/src/commands/skill-targets.ts": {
			uses: { existsSync: 3, readFileSync: 1, statSync: 1 },
			why: "tool detection; a project's skill file is checked by the guard before it is read",
		},
		"packages/board/src/commands/skill.ts": {
			uses: { mkdirSync: 1, writeFileSync: 1 },
			why: "the --global install in the user's own home; a project install goes through the guard",
		},
		"packages/board/src/owner-roots.ts": {
			uses: {
				existsSync: 1,
				mkdir: 1,
				readFile: 1,
				realpathSync: 2,
				writeFileAtomic: 1,
			},
			why: "the owner's record in their own mfw home, refused inside any repository",
		},
		"packages/board/src/project.ts": {
			uses: { existsSync: 2 },
			why: "finding board.yaml; it is read through the guard",
		},
		"packages/daemon/src/board-config-edit.ts": {
			uses: { existsSync: 1 },
			why: "whether the board folder is there before running git in it",
		},
		"packages/daemon/src/board-guard.ts": {
			uses: { existsSync: 2 },
			why: "whether two names exist at attach, after the board folder was judged",
		},
		"packages/daemon/src/board-inspect.ts": {
			uses: { stat: 3 },
			why: "whether a folder the owner typed has a board.yaml and a .git",
		},
		"packages/daemon/src/boot.ts": {
			uses: { realpathSync: 2, stat: 4 },
			why: "where the project and its board really are, whether a database mfw set aside is still there, and whether another copy's .mfw is a folder; nothing is read",
		},
		"packages/daemon/src/database-binding.ts": {
			uses: { lstat: 6, mkdir: 1, readdir: 1, rename: 2 },
			why: "the kinds of the database files and set-aside folders in .mfw, links not followed, and moves between them after assertPlainStateDir (checked then, not while it moves); a linked database is never opened, and SQLite does not open a linked journal",
		},
		"packages/daemon/src/docs.ts": {
			uses: { realpath: 1 },
			why: "judging a documentation folder the owner typed; listing and reading go through a guard",
		},
		"packages/daemon/src/ownership.ts": {
			uses: {
				lstat: 1,
				readdir: 3,
				readlink: 1,
				readFileSync: 2,
				realpath: 2,
				realpathSync: 1,
				stat: 1,
				writeFile: 1,
			},
			why: "the ownership checks themselves: kinds and link targets under .mfw and the board, and which folder a path is; the only content read or written is a run clone's marker, in mfw's own home",
		},
		"packages/daemon/src/project-binding.ts": {
			uses: { realpathSync: 1 },
			why: "where a repository really is, for the key its records are filed under; nothing is read",
		},
		"packages/daemon/src/project-boundaries.ts": {
			uses: { realpath: 2 },
			why: "judging where the configured board folder is, before it is accepted",
		},
		"packages/daemon/src/repo-view.ts": {
			uses: { readProjectFile: 2, realpath: 2, stat: 1 },
			why: "which listed worktrees are this repository's, from git's own records at paths already resolved; file reads go through a guard",
		},
		"packages/daemon/src/resources/identity.ts": {
			uses: { readFile: 1 },
			why: "the kernel's boot id under /proc; the project's identity file goes through the guard",
		},
		"packages/daemon/src/resources/store.ts": {
			uses: { mkdir: 1 },
			why: "the folder of the host's own resource records, in mfw's home",
		},
		"packages/daemon/src/supervisor.ts": {
			uses: { lstat: 1, readdir: 1 },
			why: "the time a run's events file changed, a link not followed, and folder names for a list nothing calls; no content is read or changed",
		},
		"packages/daemon/src/tasks/board-git.ts": {
			uses: { existsSync: 3 },
			why: "git's own state files and which board paths exist; git does the reading",
		},
		"packages/daemon/src/tasks/index.ts": {
			uses: { existsSync: 1 },
			why: "whether the tasks folder is there at all (the mass-delete breaker)",
		},
		"packages/daemon/src/triggers/arming.ts": {
			uses: {
				mkdir: 1,
				readdir: 1,
				readFile: 2,
				stat: 1,
				writeFileAtomic: 1,
			},
			why: "the arming records in mfw's own home, and older files beside them, from which only trigger ids and their age are taken",
		},
		"packages/daemon/src/triggers/script-action.ts": {
			uses: { existsSync: 2 },
			why: "whether the host's own checkout holds a lockfile",
		},
		"packages/daemon/src/verifier.ts": {
			uses: { lstat: 1 },
			why: "the kind of two names in a verifier clone; a link is reported as a link",
		},
		"packages/daemon/src/workspace.ts": {
			uses: { lstat: 1, realpath: 1, stat: 5 },
			why: "the base's real path, and the kind of what the guard resolved; reads and listings go through the guard",
		},
	};

async function matching(patterns: readonly string[]): Promise<string[]> {
	const found = new Set<string>();
	for (const pattern of patterns) {
		for await (const file of new Bun.Glob(pattern).scan({ cwd: ROOT })) {
			found.add(file);
		}
	}
	return [...found].sort();
}

const source = (file: string) => readFile(join(ROOT, file), "utf8");

describe("repository-facing files open paths through the guard", () => {
	test("each opens only what is listed, as often, with a reason", async () => {
		const files = await matching(REPOSITORY_FACING);
		expect(files.length).toBeGreaterThan(60);
		const wrong: string[] = [];
		for (const file of files) {
			const used = fileCalls(await source(file));
			const allowed = REVIEWED[file]?.uses ?? {};
			for (const name of new Set([
				...Object.keys(used),
				...Object.keys(allowed),
			])) {
				const [is, may] = [used[name] ?? 0, allowed[name] ?? 0];
				if (is !== may) {
					wrong.push(`${file}: ${name} is called ${is} times, listed ${may}`);
				}
			}
		}
		for (const file of Object.keys(REVIEWED)) {
			if (!files.includes(file)) wrong.push(`${file}: listed, not scanned`);
		}
		expect(wrong).toEqual([]);
		for (const entry of Object.values(REVIEWED)) {
			expect(entry.why.length).toBeGreaterThan(10);
		}
	});

	test("a new host file that names .mfw and uses node:fs must be listed", async () => {
		const scanned = new Set(await matching(REPOSITORY_FACING));
		const open: string[] = [];
		const still = new Set<string>();
		for (const file of await matching(["packages/daemon/src/**/*.ts"])) {
			if (scanned.has(file)) continue;
			const text = await source(file);
			if (!/["'`][^"'`\n]*\.mfw\b/.test(text)) continue;
			if (!/from\s+"(?:node:)?fs(?:\/promises)?"/.test(text)) continue;
			if (NOT_COVERED.has(file)) still.add(file);
			else open.push(file);
		}
		expect(open).toEqual([]);
		expect([...NOT_COVERED].filter((f) => !still.has(f))).toEqual([]);
	});

	test("it sees what it is meant to see", () => {
		const D = "$";
		for (const [text, expected] of [
			[
				'import { readFile, rm as remove } from "node:fs/promises";\nawait readFile(a); await remove(b); await remove(c);',
				{ readFile: 1, rm: 2 },
			],
			[
				'import * as fsp from "fs/promises";\nawait fsp.rm(a); await fsp.cp(a, b);',
				{ "* as fsp": 2 },
			],
			['const fs = await import("node:fs");', { "dynamic import": 1 }],
			["await Bun.write(path, text);", { "Bun.file/write": 1 }],
			[`await Bun.${D}\`rm -rf ${D}{p}\`;`, { shell: 1 }],
			['Bun.spawnSync(["rm", "-rf", p]);', { shell: 1 }],
			[
				'import { writeFileAtomic as w } from "@mfw/core/fsatomic";\nawait w(a, b);',
				{ writeFileAtomic: 1 },
			],
			[
				'import { readProjectFile } from "./containment/safe-file.ts";\nawait readProjectFile(p);',
				{ readProjectFile: 1 },
			],
			[
				'import type { Stats } from "node:fs";\nimport { constants, type Dirent } from "node:fs";\nlet s: import("node:fs").Stats;\n// readFile(x)',
				{},
			],
		] as const) {
			expect([text, fileCalls(text)]).toEqual([text, expected]);
		}
	});
});
