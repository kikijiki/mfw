/**
 * The no-links rule is for what a repository can shape. The host's own home is
 * the owner's: they may name it `.mfw` and keep it elsewhere through a link of
 * their own. A repository's `.mfw` stays as strict as before.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, symlink } from "node:fs/promises";
import { join } from "node:path";
import { KeyedLock } from "@mfw/board-core";
import {
	put,
	removeTemps,
	snapshot,
	temp,
	victim,
} from "../../board-core/test/support/outside.ts";
import { boot } from "../src/boot.ts";
import { gitOk } from "../src/git.ts";
import { acquireKernelLock } from "../src/kernel-lock.ts";
import { silentLogger } from "../src/log.ts";
import type { Orchestrator } from "../src/services.ts";

const running: Orchestrator[] = [];

afterEach(async () => {
	for (const o of running.splice(0)) await o.shutdown().catch(() => {});
	await removeTemps();
});

async function repo(): Promise<string> {
	const root = join(await temp("mfw-holder-"), "repo");
	await mkdir(root);
	await gitOk(["init", "-q", "-b", "main", "."], root);
	await gitOk(["config", "user.email", "t@t"], root);
	await gitOk(["config", "user.name", "t"], root);
	await put(root, { "app.ts": "export const x = 1;\n" });
	await gitOk(["add", "-A"], root);
	await gitOk(["commit", "-qm", "init"], root);
	return root;
}

/** `<holder>/.mfw`, the owner's link to a folder on another disk. */
async function linkedHome(): Promise<{ home: string; disk: string }> {
	const holder = await temp("mfw-owner-");
	const disk = join(holder, "disk");
	await mkdir(disk);
	const home = join(holder, ".mfw");
	await symlink(disk, home);
	return { home, disk };
}

async function server(home: string): Promise<Orchestrator> {
	const o = await boot({
		projects: [],
		mfwHome: home,
		log: silentLogger(),
		autostart: false,
		hostLiveness: { inspect: async () => "live" as const },
	});
	running.push(o);
	return o;
}

describe("a host home named .mfw that is the owner's link", () => {
	test("the server starts, attaches and keeps its locks there", async () => {
		const { home, disk } = await linkedHome();
		const o = await server(home);
		const svc = await o.attach({ name: "app", root: await repo() });
		expect((await svc.tasks.create({ title: "one" })).id).toBeTruthy();
		expect(o.notices()).toEqual([]);
		const lock = await acquireKernelLock(join(home, "another.lock"));
		await lock.release();
		let held = false;
		await new KeyedLock(join(home, "env", "locks")).with("k", async () => {
			held = true;
		});
		expect(held).toBe(true);
		expect(existsSync(join(disk, "env", "locks", "k.lock"))).toBe(true);
	});

	test("a repository's own linked .mfw is still refused, beside that home", async () => {
		const { home } = await linkedHome();
		const o = await server(home);
		const other = await victim();
		const root = await repo();
		await symlink(other.dir, join(root, ".mfw"));
		const said = await o.attach({ name: "bad", root }).then(
			() => "(attached)",
			(e: Error) => e.message,
		);
		expect(said).toContain("no link is allowed there");
		expect(await snapshot(other.dir)).toBe(other.before);
	});

	test("a project whose .mfw is that home is refused", async () => {
		const root = await repo();
		const home = join(root, ".mfw");
		await mkdir(home);
		const o = await server(home);
		const said = await o.attach({ name: "self", root }).then(
			() => "(attached)",
			(e: Error) => e.message,
		);
		expect(said).toContain("is mfw's own home");
	});
});

/** What attaching says: "(attached)", or why not. */
const attaching = (
	o: Orchestrator,
	input: { name: string; root: string; boardRoot?: string },
) =>
	o.attach(input).then(
		() => "(attached)",
		(e: Error) => e.message,
	);

// A home among a project's files: whatever a clone or a merge brings could land
// among mfw's trusted settings.
describe("a host home inside the project", () => {
	const REFUSED = "mfw's own home is inside";

	test("is refused wherever in the project it is, new or not", async () => {
		for (const [at, made] of [
			["state", true],
			[".mfw/home", true],
			["vendor/not-yet-made", false],
		] as const) {
			const root = await repo();
			const home = join(root, at);
			if (made) await mkdir(home, { recursive: true });
			const o = await server(home);
			const said = await attaching(o, { name: "app", root });
			expect([at, said]).toEqual([at, expect.stringContaining(REFUSED)]);
			expect(said).toContain("set MFW_HOME to a folder outside it");
		}
	});

	test("is refused where it is the project's folder itself", async () => {
		const root = await repo();
		const o = await server(root);
		expect(await attaching(o, { name: "app", root })).toContain(REFUSED);
	});

	test("is found where a link of the owner's leads into the project", async () => {
		const root = await repo();
		await mkdir(join(root, "state"));
		const door = join(await temp("mfw-door-"), "home");
		await symlink(join(root, "state"), door);
		const o = await server(door);
		expect(await attaching(o, { name: "app", root })).toContain(REFUSED);
	});

	// A link in the project is the project's to change: what it leads to now
	// says nothing about where the home will be.
	test("is refused behind a link in the project that leads outside", async () => {
		const root = await repo();
		const outside = await temp("mfw-outside-home-");
		await symlink(outside, join(root, "state"));
		const o = await server(join(root, "state", "home"));
		expect(await attaching(o, { name: "app", root })).toContain(REFUSED);
	});

	test("is refused inside a board folder kept apart from the code", async () => {
		const boards = await repo();
		const home = join(boards, "state");
		await mkdir(home);
		const o = await server(home);
		const said = await attaching(o, {
			name: "app",
			root: await repo(),
			boardRoot: boards,
		});
		expect(said).toContain(REFUSED);
	});

	test("beside the project, or named like its start, is not inside it", async () => {
		const root = await repo();
		const home = `${root}-home`;
		await mkdir(home);
		const o = await server(home);
		expect(await attaching(o, { name: "app", root })).toBe("(attached)");
	});
});
