/**
 * A refused path must never change what mfw does without telling the owner:
 * what is left out is listed with what mfw does instead and the fix, until it
 * is fixed, and a project that could not open stays listed with its reason.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { cp, mkdir, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import {
	put,
	removeTemps,
	temp,
} from "../../board-core/test/support/outside.ts";
import { boot, type ProjectConfig } from "../src/boot.ts";
import { defaultBoardYaml } from "../src/default-board-config.ts";
import { gitOk } from "../src/git.ts";
import { isPlainSentence } from "../src/lead/plain-errors.ts";
import { silentLogger } from "../src/log.ts";
import type { Orchestrator } from "../src/services.ts";

const running: Orchestrator[] = [];

afterEach(async () => {
	for (const o of running.splice(0)) await o.shutdown().catch(() => {});
	await removeTemps();
});

async function server(
	projects: ProjectConfig[] = [],
	mfwHome?: string,
): Promise<Orchestrator> {
	const o = await boot({
		projects,
		mfwHome: mfwHome ?? (await temp("mfw-home-")),
		log: silentLogger(),
		autostart: false,
		hostLiveness: { inspect: async () => "live" as const },
	});
	running.push(o);
	return o;
}

async function repo(files: Record<string, string> = {}): Promise<string> {
	const root = join(await temp("mfw-holder-"), "repo");
	await mkdir(root);
	await gitOk(["init", "-q", "-b", "main", "."], root);
	await gitOk(["config", "user.email", "t@t"], root);
	await gitOk(["config", "user.name", "t"], root);
	await put(root, { "app.ts": "export const x = 1;\n", ...files });
	await gitOk(["add", "-A"], root);
	await gitOk(["commit", "-qm", "init"], root);
	return root;
}

const TEMPLATE = "## Goal\n\n<!-- required -->\n";

/** Boards in one repository that share templates through a committed link inside it. */
async function sharedTemplates(): Promise<{ code: string; board: string }> {
	const boards = await repo({
		"_shared/templates/task.md": TEMPLATE,
		"projects/app/board.yaml": defaultBoardYaml("AA"),
	});
	const board = join(boards, "projects", "app");
	await symlink("../../_shared/templates", join(board, "templates"));
	await gitOk(["add", "-A"], boards);
	await gitOk(["commit", "-qm", "shared templates"], boards);
	return { code: await repo(), board };
}

describe("a refused template", () => {
	test("is listed at attach, holds the task visibly, and stops counting once fixed", async () => {
		const { code, board } = await sharedTemplates();
		const o = await server();
		const svc = await o.attach({ name: "app", root: code, boardRoot: board });
		// Told before any task needs it.
		const told = o.notices();
		expect(told.map((n) => [n.project, n.kind])).toEqual([["app", "left-out"]]);
		const [notice] = told;
		expect(isPlainSentence(notice?.message ?? "")).toBe(true);
		expect(notice?.message).toContain("task template");
		expect(notice?.message).toContain("Fix: ");
		expect(notice?.consequence).toContain("stay in backlog");
		expect(JSON.stringify(notice?.quotes)).toContain("_shared/templates");

		const task = await svc.tasks.create({
			title: "has the section",
			body: "## Goal\n\ndo it\n",
		});
		expect(await svc.tasks.promoteReady()).toEqual([]);
		const view = await svc.tasks.get(task.id);
		expect([view?.status, view?.templateUnreadable]).toEqual(["backlog", true]);
		expect((await svc.tasks.list())[0]?.templateUnreadable).toBe(true);
		expect(o.notices()).toHaveLength(1);

		await rm(join(board, "templates"));
		await cp(
			join(board, "..", "..", "_shared", "templates"),
			join(board, "templates"),
			{
				recursive: true,
			},
		);
		expect(o.notices()).toEqual([]);
		expect(await svc.tasks.promoteReady()).toEqual([task.id]);
		expect((await svc.tasks.get(task.id))?.templateUnreadable).toBeUndefined();
	});
});

describe("other refusals that leave something out", () => {
	test("a link pulled in while running is listed on its own desk only", async () => {
		const o = await server();
		const one = await repo();
		const two = await repo();
		const svc = await o.attach({ name: "one", root: one });
		await o.attach({ name: "two", root: two });
		expect(o.notices()).toEqual([]);
		const outside = await temp("mfw-outside-");
		await rm(join(one, ".mfw", "triggers"), { recursive: true, force: true });
		await symlink(outside, join(one, ".mfw", "triggers"));
		await svc.triggers.reconcile();
		await svc.triggers.reconcile();
		const told = o.notices();
		expect(told.map((n) => [n.project, n.kind])).toEqual([["one", "left-out"]]);
		expect(told[0]?.consequence).toContain("left out");
	});

	test("a linked .git/info/exclude is not only a log line", async () => {
		const root = await repo();
		const outside = await temp("mfw-outside-");
		await put(outside, { exclude: "mine\n" });
		await rm(join(root, ".git", "info", "exclude"), { force: true });
		await mkdir(join(root, ".git", "info"), { recursive: true });
		await symlink(
			join(outside, "exclude"),
			join(root, ".git", "info", "exclude"),
		);
		const o = await server();
		await o.attach({ name: "app", root });
		const told = o.notices();
		expect(told.map((n) => n.kind)).toEqual(["left-out"]);
		expect(told[0]?.consequence).toContain("git status");
	});
});

describe("a project that could not open at start", () => {
	test("stays listed with its reason and fix, and goes when removed", async () => {
		const refused = await repo();
		await mkdir(join(refused, ".mfw"), { recursive: true });
		const disk = await temp("mfw-disk-");
		await symlink(disk, join(refused, ".mfw", "runs"));
		const home = await temp("mfw-home-");
		const gone = join(await temp("mfw-gone-"), "not-there");
		const configured = [
			{ name: "moved-runs", root: refused },
			{ name: "gone", root: gone },
		];
		await put(home, {
			"config.json": JSON.stringify({ projects: configured }),
		});
		const o = await server(configured, home);
		expect(o.list()).toEqual([]);
		const told = o.notices();
		expect(told.map((n) => [n.project, n.kind])).toEqual([
			["moved-runs", "unopened"],
			["gone", "unopened"],
		]);
		expect(isPlainSentence(told[0]?.message ?? "")).toBe(true);
		expect(told[0]?.message).toContain("Fix: ");
		expect(JSON.stringify(told[0]?.quotes)).toContain(".mfw/runs");
		// Any other failure: mfw's sentence, and the error only as a quotation.
		expect(told[1]?.message).toBe("mfw could not open this project.");
		expect(told[1]?.quotes.map((q) => q.label)).toEqual(["it said"]);
		for (const n of told) expect(n.consequence).toContain("restart mfw");

		await o.detach("gone");
		expect(o.notices().map((n) => n.project)).toEqual(["moved-runs"]);
	});
});
