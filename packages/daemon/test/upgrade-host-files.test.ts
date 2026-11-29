import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { authServiceFor } from "../src/auth/service.ts";
import { boot } from "../src/boot.ts";
import { WorkloadSecretGrantStore } from "../src/credentials.ts";
import { readGrantFile } from "../src/grant-file.ts";
import { runGrantsCommand } from "../src/grants-cli.ts";
import { jsonErrorPosition } from "../src/json-position.ts";
import { silentLogger } from "../src/log.ts";
import {
	projectBinding,
	workloadSecretResolver,
} from "../src/project-binding.ts";
import type { Orchestrator, ProjectServices } from "../src/services.ts";
import { cleanDirs, repo, seedLegacy, temp } from "./support/legacy-upgrade.ts";

/**
 * Files on the host that people edit by hand. A mistake in one must not stop a
 * project attaching; where the file decides what is granted, it then grants
 * nothing and says where it is wrong.
 */

const running: Orchestrator[] = [];

afterEach(async () => {
	for (const o of running.splice(0)) await o.shutdown().catch(() => {});
	await cleanDirs();
});

async function serve(
	home: string,
	projects: { name: string; root: string }[],
): Promise<Orchestrator> {
	const o = await boot({
		projects,
		mfwHome: home,
		log: silentLogger(),
		autostart: false,
	});
	running.push(o);
	return o;
}

const entry = (id: string, more: Record<string, unknown> = {}) => ({
	id,
	projectId: "p",
	taskIds: null,
	environment: id.toUpperCase().replaceAll("-", "_"),
	source: { kind: "secret", id },
	...more,
});

const file = (grants: Record<string, unknown>) =>
	JSON.stringify({ version: 1, grants }, null, 2);

const notes = async (svc: ProjectServices, what: string) =>
	(await svc.inbox.list()).filter((i) =>
		i.id.startsWith(`host_grant:${what}:`),
	);

describe("a broken secret grant file", () => {
	for (const [what, text, at] of [
		["is not JSON", '{\n  "version": 1,\n  "grants": {,}\n}\n', "line 3"],
		["has a trailing comma", '{"version":1,"grants":{},}', "line 1, column 26"],
		["is cut short", '{"version":1,', "line 1"],
		["has another shape", '{"version":2,"grants":{}}', ""],
		["is empty", "", "line 1, column 1"],
	] as const)
		test(`that ${what} still lets the project attach, with no grant and a note saying where`, async () => {
			const home = await temp("mfw-up-home-");
			const path = join(home, "workload-secret-grants.json");
			await writeFile(path, text);
			const root = await repo();
			const o = await serve(home, [{ name: "demo", root }]);
			const svc = o.get("demo");
			expect(o.list().map((s) => s.name)).toEqual(["demo"]);

			const [note] = await notes(svc, "grants_file");
			expect(note?.detail).toContain(path);
			expect(note?.detail).toContain(at);
			expect(note?.detail).toContain("no run gets a secret");
			const resolve = workloadSecretResolver(
				WorkloadSecretGrantStore.at(home),
				{
					getSecretVersioned: async () => ({ value: "x", version: "v" }),
					getVersioned: async () => undefined,
				},
				projectBinding(svc.projectId, root),
			);
			await expect(
				resolve({
					projectId: svc.projectRef,
					taskId: null,
					grantIds: ["a"],
				}),
			).rejects.toThrow("is missing");
			// It is the owner's file: nothing rewrites it.
			await expect(
				WorkloadSecretGrantStore.at(home).remove("a"),
			).rejects.toThrow("will not rewrite");
			expect(await readFile(path, "utf8")).toBe(text);
		});

	test("that is fixed is read again, and the note goes", async () => {
		const home = await temp("mfw-up-home-");
		const path = join(home, "workload-secret-grants.json");
		await writeFile(path, "{ nope");
		const o = await serve(home, [{ name: "demo", root: await repo() }]);
		expect(await notes(o.get("demo"), "grants_file")).toHaveLength(1);
		await writeFile(path, file({}));
		expect(await notes(o.get("demo"), "grants_file")).toEqual([]);
	});

	test("one bad entry is left out alone; the others still work", () => {
		const read = readGrantFile(
			file({
				good: entry("good"),
				broken: entry("broken", { environment: "not a name" }),
			}),
		);
		expect(Object.keys(read.grants)).toEqual(["good"]);
		expect(read.problem?.kind).toBe("entries");
		expect(read.problem?.entries).toEqual(["broken"]);
		expect(read.problem?.at?.line).toBeGreaterThan(1);
	});

	test("when which entry is meant is not certain, none is used", () => {
		// A left-out entry calling itself by a good entry's id.
		const claimed = readGrantFile(
			file({ good: entry("good"), other: entry("good") }),
		);
		expect(Object.keys(claimed.grants)).toEqual([]);
		expect(claimed.problem?.kind).toBe("repeated");
		// The same key twice: JSON keeps the last without a word.
		const twice = readGrantFile(
			`{"version":1,"grants":{"a":${JSON.stringify(entry("a"))},\n"a":${JSON.stringify(entry("a", { projectId: "q" }))}}}`,
		);
		expect(Object.keys(twice.grants)).toEqual([]);
		expect(twice.problem?.kind).toBe("repeated");
		expect(twice.problem?.at?.line).toBe(2);
	});

	test("an entry named __proto__ is left out with a warning, not lost without one", () => {
		const entry = (id: string) =>
			`${JSON.stringify(id)}: ${JSON.stringify({
				id,
				projectId: "p",
				root: "/r",
				taskIds: null,
				environment: "TOKEN",
				source: { kind: "secret", id: "s" },
			})}`;
		const file = readGrantFile(
			`{"version":1,"grants":{${entry("__proto__")},${entry("b")}}}`,
		);
		expect(Object.keys(file.grants)).toEqual(["b"]);
		expect(Object.getPrototypeOf(file.grants)).toBe(Object.prototype);
		expect(file.problem?.kind).toBe("entries");
		expect(file.problem?.entries).toEqual(["__proto__"]);
	});

	test("the position of a syntax error", () => {
		expect(jsonErrorPosition('{"a":1,}')).toEqual({ line: 1, column: 8 });
		expect(jsonErrorPosition('{\n  "a" 1}')).toEqual({ line: 2, column: 7 });
		expect(jsonErrorPosition("[1, 2")).toEqual({ line: 1, column: 6 });
		expect(jsonErrorPosition('{"a": tru}')).toEqual({ line: 1, column: 7 });
		expect(jsonErrorPosition('{"a":1}}')).toEqual({ line: 1, column: 8 });
	});
});

describe("every other host file someone may edit by hand", () => {
	for (const name of [
		"hosts.json",
		"credentials.json",
		"chat-budget.json",
		"workload-secret-grants.json",
		"mcp-token",
		"reopen/anything.json",
		"triggers/by-project/anything.json",
		"triggers/old_name.json",
		"env/trust.json",
		"auth.db",
	])
		test(`a broken ${name} does not stop a project attaching`, async () => {
			const home = await temp("mfw-up-home-");
			await mkdir(join(home, name, ".."), { recursive: true });
			await writeFile(join(home, name), "{ this is not it");
			const o = await serve(home, [{ name: "demo", root: await repo() }]);
			expect(o.list().map((s) => s.name)).toEqual(["demo"]);
			// The desk still renders its notes, and the ones that decide what
			// can run name the file.
			const items = await o.get("demo").inbox.list();
			if (name === "hosts.json" || name === "credentials.json") {
				const [note] = await notes(o.get("demo"), "host_file");
				expect(note?.detail).toContain(join(home, name));
				expect(note?.detail).toContain("line 1, column 3");
			}
			expect(Array.isArray(items)).toBe(true);
		});

	test("a broken arming file of this project's own does not stop it attaching", async () => {
		const home = await temp("mfw-up-home-");
		const root = await repo();
		let o = await serve(home, [{ name: "demo", root }]);
		const { armingPath } = await import("../src/triggers/arming.ts");
		const path = armingPath(home, {
			projectId: o.get("demo").projectId,
			root,
		});
		await o.shutdown();
		running.length = 0;
		await mkdir(join(path, ".."), { recursive: true });
		await writeFile(path, "{ broken");
		o = await serve(home, [{ name: "demo", root }]);
		expect(o.list().map((s) => s.name)).toEqual(["demo"]);
	});
});

describe("tokens made for a name only", () => {
	test("reach nothing, and the desk of that name is told once, with their names", async () => {
		const home = await temp("mfw-up-home-");
		const auth = await authServiceFor(home);
		const setup = (await auth.beginFirstRun()) as string;
		await auth.setup(setup, "correct horse battery");
		const read = { scopes: ["board:read"] as const };
		// As the older version issued it: a name, and no binding.
		await auth.createToken({ ...read, name: "ci-old", project: "demo" });
		await auth.createToken({ ...read, name: "everywhere", project: null });
		await auth.createToken({ ...read, name: "orphan", project: "gone" });
		const o = await serve(home, [
			{ name: "demo", root: await repo() },
			{ name: "second", root: await repo() },
		]);
		const told = new Map<string, string>();
		for (const svc of o.list())
			told.set(
				svc.name,
				(await notes(svc, "tokens")).map((n) => n.detail).join(),
			);
		const all = [...told.values()].join("\n");
		expect(told.get("demo")).toContain("ci-old");
		expect(all.split("ci-old").length - 1).toBe(1);
		// One for no attached desk is told on one of them; an owner-wide one is not lost.
		expect(all.split("orphan").length - 1).toBe(1);
		expect(all).not.toContain("everywhere");
		expect(all).not.toContain("mfwt_");
	});
});

describe("mfw grants regrant", () => {
	async function machine() {
		const home = await temp("mfw-up-home-");
		const root = await repo();
		const id = await seedLegacy(home, root, async (legacy) => legacy.id);
		await writeFile(
			join(home, "config.json"),
			JSON.stringify({ projects: [{ name: "demo", root }] }),
		);
		const path = join(home, "workload-secret-grants.json");
		await writeFile(
			path,
			file({
				old: entry("old", { projectId: id }),
				elsewhere: entry("elsewhere", { projectId: id, root: "/other" }),
				stranger: entry("stranger", { projectId: crypto.randomUUID() }),
			}),
		);
		const out: string[] = [];
		const asked: string[] = [];
		const run = (
			answer: string | null,
			env: Record<string, string> = {},
			args = ["regrant"],
		) =>
			runGrantsCommand(args, {
				home,
				env,
				out: (l) => out.push(l),
				err: (l) => out.push(l),
				ask: async (q) => {
					asked.push(q);
					return answer;
				},
			});
		return { home, root, path, out, asked, run, id };
	}

	test("shows each grant and its path, and writes only after yes", async () => {
		const m = await machine();
		const before = await readFile(m.path, "utf8");
		for (const answer of ["", "y", "no", null])
			expect(await m.run(answer)).toBe(1);
		expect(await readFile(m.path, "utf8")).toBe(before);
		expect(m.out.join("\n")).toContain(m.root);
		expect(m.out.join("\n")).toContain('"old"');

		expect(await m.run("yes")).toBe(0);
		const grants = JSON.parse(await readFile(m.path, "utf8")).grants;
		expect(grants.old.root).toBe(m.root);
		expect(grants.elsewhere.root).toBe("/other");
		expect(grants.stranger.root).toBeUndefined();
	});

	test("is refused inside a run, and writes nothing over a broken file or a grant that changed", async () => {
		const m = await machine();
		const before = await readFile(m.path, "utf8");
		expect(await m.run("yes", { MFW_RUN_ID: "R1" })).toBe(1);
		expect(m.asked).toEqual([]);
		expect(await readFile(m.path, "utf8")).toBe(before);

		const changed = before.replace('"OLD"', '"SOMETHING_ELSE"');
		expect(
			await runGrantsCommand(["regrant"], {
				home: m.home,
				env: {},
				out: () => {},
				err: () => {},
				ask: async () => {
					await writeFile(m.path, changed);
					return "yes";
				},
			}),
		).toBe(1);
		expect(await readFile(m.path, "utf8")).toBe(changed);

		await writeFile(m.path, "{ broken");
		expect(await m.run("yes")).toBe(1);
		expect(await readFile(m.path, "utf8")).toBe("{ broken");
	});

	test("gives no path the host does not know the project at", async () => {
		const m = await machine();
		const { cp, rm } = await import("node:fs/promises");
		const copy = join(await temp("mfw-up-copy-"), "repo");
		await cp(m.root, copy, { recursive: true });
		await rm(join(copy, ".mfw", "mfw.db"), { force: true });
		await writeFile(
			join(m.home, "config.json"),
			JSON.stringify({ projects: [{ name: "copy", root: copy }] }),
		);
		const before = await readFile(m.path, "utf8");
		expect(await m.run("yes")).toBe(0);
		expect(m.asked).toEqual([]);
		expect(await readFile(m.path, "utf8")).toBe(before);
	});

	test("anything else is the usage", async () => {
		const m = await machine();
		expect(await m.run("yes", {}, ["regrant", "--yes"])).toBe(2);
		expect(await m.run("yes", {}, [])).toBe(2);
	});
});
