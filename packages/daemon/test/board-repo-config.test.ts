/**
 * A board kept in a repository of its own, which somebody else may have
 * written: a copy brings its `.git/config`. Attach audits the repository git
 * takes from the board folder. One that only holds a link on the way is not
 * that one: the only git run in it is the link check, with no transport and no
 * fetch. Every later command goes through the runner, which refuses a config
 * copied in since.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, symlink } from "node:fs/promises";
import { join } from "node:path";
import { errorText } from "@mfw/board-core";
import {
	put,
	removeTemps,
	temp,
} from "../../board-core/test/support/outside.ts";
import {
	claimPartialClone,
	missingFoldedTree,
	plainGit,
	plantedProgram,
	repository,
	setConfig,
} from "../../board-core/test/support/partial-clone.ts";
import { boot } from "../src/boot.ts";
import { defaultBoardYaml } from "../src/default-board-config.ts";
import { silentLogger } from "../src/log.ts";
import type { Orchestrator } from "../src/services.ts";

const running: Orchestrator[] = [];
afterEach(async () => {
	for (const o of running.splice(0)) await o.shutdown().catch(() => {});
	await removeTemps();
});

async function server(): Promise<Orchestrator> {
	const o = await boot({
		projects: [],
		mfwHome: await temp("mfw-home-"),
		log: silentLogger(),
		autostart: false,
		hostLiveness: { inspect: async () => "live" as const },
	});
	running.push(o);
	return o;
}

const codeRepo = async () =>
	repository(join(await temp(), "code"), { "app.ts": "x\n" });

describe("a separate board repository's own config", () => {
	test("on the way through a link: attach refuses and runs nothing", async () => {
		const program = await plantedProgram();
		const boards = await repository(join(await temp(), "copied-boards"), {
			"kept/a.txt": "a\n",
			"folded/inner/b.txt": "b\n",
		});
		await missingFoldedTree(boards);
		claimPartialClone(boards, program.path, "the remote's upload-pack program");
		const real = await temp("mfw-real-board-");
		await put(real, { "board.yaml": defaultBoardYaml("DM") });
		await mkdir(join(boards, "folded"), { recursive: true });
		await symlink(real, join(boards, "folded", "board"));
		const o = await server();
		const refused = await o
			.attach({
				name: "p",
				root: await codeRepo(),
				boardRoot: join(boards, "folded", "board"),
			})
			.then(() => "(attached)", errorText);
		expect(program.ran()).toBe(false);
		expect(refused).toContain("git could not say");
	});

	test("as the board's own repository: nothing runs, and nothing is committed", async () => {
		const program = await plantedProgram();
		const boards = await repository(join(await temp(), "board-repo"), {
			"board.yaml": defaultBoardYaml("DM"),
			"tasks/.keep": "",
		});
		const o = await server();
		const code = await codeRepo();
		const svc = await o.attach({ name: "p", root: code, boardRoot: boards });
		const head = () => plainGit(boards, "rev-parse", "HEAD").out;
		const before = head();
		// The claim comes after attach, as a later copy over `.git/config` would.
		claimPartialClone(boards, program.path, "the remote's upload-pack program");
		setConfig(boards, "core.fsmonitor", program.path);
		await svc.tasks.create({ title: "one" });
		expect(await svc.board.flush()).toBeNull();
		expect(program.ran()).toBe(false);
		expect(head()).toBe(before);
	});
});
