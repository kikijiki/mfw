import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
	cp,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { engineKv } from "@mfw/db/schema";
import { boot } from "../src/boot.ts";
import { loadConfig, saveConfig } from "../src/config.ts";
import { git } from "../src/git.ts";
import { deskForAddress } from "../src/lead/desk-name.ts";
import { silentLogger } from "../src/log.ts";
import {
	isProjectRef,
	projectRef,
	readProjectBinding,
} from "../src/project-binding.ts";
import { holdAppliesTo, projectHoldKey } from "../src/provider-holds.ts";
import type { Orchestrator, ProjectServices } from "../src/services.ts";
import { armingPath } from "../src/triggers/arming.ts";

/**
 * What is granted to a project follows the project, not its name. Loading the
 * config may rewrite a name, and two names can look alike in a file name.
 * These boot the real daemon over a temporary home.
 */

const HASH = `sha256:${"0".repeat(64)}`;

const DEF = `---
id: deploy
title: Deploy
on:
  type: merge.completed
action: notify
message: "x"
secrets: [deploy_token]
---
`;

const dirs: string[] = [];
const running: Orchestrator[] = [];

afterEach(async () => {
	for (const o of running.splice(0)) await o.shutdown().catch(() => {});
	for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function temp(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	dirs.push(dir);
	return dir;
}

async function repo(): Promise<string> {
	const root = await temp("mfw-bind-repo-");
	await git(["init", "-q", "-b", "main", "."], root);
	await git(["config", "user.email", "t@t"], root);
	await git(["config", "user.name", "t"], root);
	await writeFile(join(root, "app.ts"), "export const x = 1;\n");
	await git(["add", "app.ts"], root);
	await git(["commit", "-qm", "init"], root);
	await mkdir(join(root, ".mfw", "triggers"), { recursive: true });
	await writeFile(join(root, ".mfw", "triggers", "deploy.md"), DEF);
	return root;
}

/** Boot over `home` with these stored `[name, root]` entries, as the server does. */
async function serve(
	home: string,
	entries?: readonly (readonly [string, string])[],
): Promise<Orchestrator> {
	if (entries)
		await writeFile(
			join(home, "config.json"),
			JSON.stringify({
				projects: entries.map(([name, root]) => ({ name, root })),
			}),
		);
	const o = await boot({
		projects: (await loadConfig(home)).projects,
		log: silentLogger(),
		autostart: false,
		mfwHome: home,
	});
	running.push(o);
	return o;
}

async function stop(o: Orchestrator): Promise<void> {
	await o.shutdown();
	running.splice(running.indexOf(o), 1);
}

const trigger = async (svc: ProjectServices) => {
	const view = (await svc.triggers.list()).find((v) => v.id === "deploy");
	if (!view) throw new Error("no trigger");
	return view;
};

const arm = (svc: ProjectServices) =>
	svc.triggers.arm("deploy", { secrets: ["deploy_token"] });

const rearmNotes = async (svc: ProjectServices) =>
	(await svc.inbox.list()).filter((i) => i.id.includes("::rearm:"));

/** An arming file as earlier versions wrote it: no owner stated, keyed by name. */
async function legacyArming(home: string, file: string): Promise<void> {
	await mkdir(join(home, "triggers"), { recursive: true });
	await writeFile(
		join(home, "triggers", file),
		JSON.stringify({
			deploy: {
				hash: HASH,
				armedAt: 1,
				armedBy: "operator",
				secrets: ["deploy_token"],
			},
		}),
	);
}

const nothingGranted = async (svc: ProjectServices) => {
	const view = await trigger(svc);
	expect(view.state).toBe("unarmed");
	expect(view.grantedSecrets).toEqual([]);
	expect((await svc.triggers.reconcile()).armed).toEqual([]);
};

describe("upgrading: name-keyed arming files are not trusted", () => {
	test("the one that would be lost and the one that would be gained are both unarmed, with one note each", async () => {
		const home = await temp("mfw-bind-home-");
		const solo = await repo();
		const spaced = await repo();
		const under = await repo();
		// `solo  app` was armed as solo__app; `my_app` as my_app, which `my app` also sanitises to.
		await legacyArming(home, "solo__app.json");
		await legacyArming(home, "my_app.json");
		const o = await serve(home, [
			["solo  app", solo],
			["my  app", spaced],
			["my_app", under],
		]);
		expect(o.list().map((s) => s.name)).toEqual([
			"solo app",
			"my app",
			"my_app",
		]);
		for (const svc of o.list()) {
			await nothingGranted(svc);
			expect((await trigger(svc)).reason).toContain("arm it again");
			const notes = await rearmNotes(svc);
			expect(notes).toHaveLength(1);
			expect(notes[0]?.detail).toContain("deploy");
		}
	});

	test("arming one takes it off that desk's note only; a later disarm does not bring it back", async () => {
		const home = await temp("mfw-bind-home-");
		await legacyArming(home, "my_app.json");
		const o = await serve(home, [
			["my app", await repo()],
			["my_app", await repo()],
		]);
		const [a, b] = [o.get("my app"), o.get("my_app")];
		await arm(a);
		expect((await trigger(a)).state).toBe("armed");
		expect(await rearmNotes(a)).toEqual([]);
		await nothingGranted(b);
		expect(await rearmNotes(b)).toHaveLength(1);
		await a.triggers.disarm("deploy");
		expect(await rearmNotes(a)).toEqual([]);
	});
});

describe("arming belongs to one project", () => {
	test("`my app` and `my_app`, and two names that sanitise alike in any script, share nothing", async () => {
		const home = await temp("mfw-bind-home-");
		const names = ["my app", "my_app", "测试", "中文", "café", "caf_"];
		const entries: [string, string][] = [];
		for (const name of names) entries.push([name, await repo()]);
		const o = await serve(home, entries);
		await arm(o.get("my app"));
		await arm(o.get("测试"));
		await arm(o.get("café"));
		for (const name of ["my_app", "中文", "caf_"])
			await nothingGranted(o.get(name));
		for (const name of ["my app", "测试", "café"])
			expect((await trigger(o.get(name))).grantedSecrets).toEqual([
				"deploy_token",
			]);
		expect((await readdir(join(home, "triggers", "by-project"))).length).toBe(
			3,
		);
		for (const svc of o.list()) expect(isProjectRef(svc.projectRef)).toBe(true);
		expect(new Set(o.list().map((s) => s.projectRef)).size).toBe(names.length);
	});

	test("a rename keeps it, and the old name's next owner gets nothing", async () => {
		const home = await temp("mfw-bind-home-");
		const first = await repo();
		let o = await serve(home, [["before", first]]);
		await arm(o.get("before"));
		await stop(o);

		o = await serve(home, [
			["after", first],
			["before", await repo()],
		]);
		expect((await trigger(o.get("after"))).state).toBe("armed");
		await nothingGranted(o.get("before"));
	});

	test("a copy of the folder, identity file and all, is not the same project, so nothing of it is armed", async () => {
		const home = await temp("mfw-bind-home-");
		const original = await repo();
		let o = await serve(home, [["demo", original]]);
		await arm(o.get("demo"));
		await stop(o);

		const copy = join(await temp("mfw-bind-copy-"), "repo");
		await cp(original, copy, { recursive: true });
		const first = (await readProjectBinding(original))?.projectId as string;
		o = await serve(home, [["demo", copy]]);
		// It attaches under an identity of its own; the original keeps its.
		expect((await readProjectBinding(copy))?.projectId).not.toBe(first);
		expect((await readProjectBinding(original))?.projectId).toBe(first);
		await nothingGranted(o.get("demo"));
	});

	test("another project at the same path (a new identity) is not armed", async () => {
		const home = await temp("mfw-bind-home-");
		const root = await repo();
		let o = await serve(home, [["demo", root]]);
		await arm(o.get("demo"));
		await stop(o);

		await rm(join(root, ".mfw", "state", "project.json"));
		o = await serve(home, [["demo", root]]);
		await nothingGranted(o.get("demo"));
	});

	for (const [what, change] of [
		["another id", { projectId: "someone-else" }],
		["another repository", { root: "/somewhere/else" }],
	] as const)
		test(`a file stating ${what} reads as unarmed, with the note, until armed again`, async () => {
			const home = await temp("mfw-bind-home-");
			const root = await repo();
			const o = await serve(home, [["demo", root]]);
			const svc = o.get("demo");
			await arm(svc);
			const path = armingPath(home, { projectId: svc.projectId, root });
			expect(basename(dirname(path))).toBe("by-project");
			const stored = JSON.parse(await readFile(path, "utf8"));
			await writeFile(path, JSON.stringify({ ...stored, ...change }));

			await nothingGranted(svc);
			expect(await rearmNotes(svc)).toHaveLength(1);
			await arm(svc);
			expect((await trigger(svc)).state).toBe("armed");
			expect(await rearmNotes(svc)).toEqual([]);
		});

	test("a repository the server never attached has no binding, and asking makes none", async () => {
		const root = await repo();
		expect(await readProjectBinding(root)).toBeNull();
		expect(existsSync(join(root, ".mfw", "state"))).toBe(false);
	});
});

describe("holds and dismissals survive a rename", () => {
	test("a hold on one project follows it, and never another that takes the name", async () => {
		const home = await temp("mfw-bind-home-");
		const first = await repo();
		let o = await serve(home, [["before", first]]);
		const held = o.get("before").projectRef;
		await o.providerHolds.report("claude-cli", {
			project: held,
			until: Date.now() + 600_000,
			reason: "rate_limit",
		});
		await stop(o);

		o = await serve(home, [
			["after", first],
			["before", await repo()],
		]);
		const view = async (name: string) =>
			(await o.providerHolds.forProject(o.get(name).projectRef).snapshot())(
				"claude-cli",
			);
		expect(await view("after")).not.toBeNull();
		expect(await view("before")).toBeNull();
	});

	test("a hold an earlier version keyed by name holds every project until it expires", async () => {
		const home = await temp("mfw-bind-home-");
		const o = await serve(home, [["a", await repo()]]);
		await o.providerHolds.hold("claude-cli#project:solo  app", {
			until: Date.now() + 600_000,
			reason: "rate_limit",
		});
		const own = (
			await o.providerHolds.forProject(o.get("a").projectRef).snapshot()
		)("claude-cli");
		expect(own).not.toBeNull();
		const ref = projectRef({ projectId: "x", root: "/x" });
		const other = projectRef({ projectId: "y", root: "/y" });
		expect(holdAppliesTo(projectHoldKey("k", ref), ref)).toBe(true);
		expect(holdAppliesTo(projectHoldKey("k", ref), other)).toBe(false);
	});

	test("a project-wide note keeps its id through a rename: a dismissal holds, and the red note's cannot", async () => {
		const home = await temp("mfw-bind-home-");
		const root = await repo();
		let o = await serve(home, [["before", root]]);
		const svc = o.get("before");
		await svc.handle.db.insert(engineKv).values([
			{
				key: "main_red",
				value: { red: true, causeTaskId: null, checks: [], since: 1 },
				updatedAt: new Date(),
			},
			{
				key: "push_refused",
				value: { at: 1, branch: "main", reason: "x" },
				updatedAt: new Date(),
			},
		]);
		const noteOf = async (s: ProjectServices, kind: string) =>
			(await s.inbox.list()).find((i) => i.kind === kind)?.id;
		const refused = await noteOf(svc, "push_refused");
		const red = await noteOf(svc, "main_red");
		if (!refused || !red) throw new Error("a note is missing");
		expect(`${refused} ${red}`).not.toContain("before");
		await svc.inbox.dismiss(refused);
		await svc.inbox.dismiss(red);
		expect(await noteOf(svc, "push_refused")).toBeUndefined();
		await stop(o);

		o = await serve(home, [["after", root]]);
		expect(await noteOf(o.get("after"), "push_refused")).toBeUndefined();
		// The way out of a hold: no dismissal speaks of it.
		expect(await noteOf(o.get("after"), "main_red")).toBe(red);
	});
});

describe("names that collide once tidied", () => {
	test("two desks, distinct identities and labels, and the odd spelling opens neither", async () => {
		const home = await temp("mfw-bind-home-");
		const o = await serve(home, [
			["a", await repo()],
			["a ", await repo()],
		]);
		const names = o.list().map((s) => s.name);
		expect(names).toEqual(["a", "a-2"]);
		expect(new Set(o.list().map((s) => s.projectRef)).size).toBe(2);
		expect(deskForAddress("a", names)).toBe("a");
		expect(deskForAddress("a-2", names)).toBe("a-2");
		// `a ` was the second desk's bookmark: it must not open the first.
		expect(deskForAddress("a ", names)).toBeNull();
		expect(deskForAddress(" a", names)).toBeNull();
		// With no sibling, a bookmark spaced otherwise still opens its desk.
		expect(deskForAddress("solo  app ", ["solo app", "b"])).toBe("solo app");
		expect(deskForAddress("gone ", ["solo app"])).toBeNull();
	});

	test("the names stay put once saved", async () => {
		const home = await temp("mfw-bind-home-");
		await saveConfig({ projects: [] }, home);
		await writeFile(
			join(home, "config.json"),
			JSON.stringify({
				projects: [
					{ name: "a ", root: "/r/one" },
					{ name: "a", root: "/r/two" },
				],
			}),
		);
		const loaded = await loadConfig(home);
		expect(loaded.projects.map((p) => [p.name, p.root])).toEqual([
			["a-2", "/r/one"],
			["a", "/r/two"],
		]);
		await saveConfig(loaded, home);
		expect(await loadConfig(home)).toEqual(loaded);
	});
});
