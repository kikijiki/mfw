import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthService } from "@mfw/daemon/auth/service";
import { boot } from "@mfw/daemon/boot";
import { loadConfig } from "@mfw/daemon/config";
import { git } from "@mfw/daemon/git";
import { silentLogger } from "@mfw/daemon/log";
import type { Orchestrator } from "@mfw/daemon/services";
import { appRouter } from "../src/root.ts";
import { createCallerFactory } from "../src/trpc.ts";

/** A token's project scope, with a real auth store, daemon and router. */

const dirs: string[] = [];
const closers: (() => unknown)[] = [];

afterEach(async () => {
	for (const close of closers.splice(0).reverse()) await close();
	for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function temp(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	dirs.push(dir);
	return dir;
}

async function repo(): Promise<string> {
	const root = await temp("mfw-tok-repo-");
	await git(["init", "-q", "-b", "main", "."], root);
	await git(["config", "user.email", "t@t"], root);
	await git(["config", "user.name", "t"], root);
	await writeFile(join(root, "app.ts"), "export const x = 1;\n");
	await git(["add", "app.ts"], root);
	await git(["commit", "-qm", "init"], root);
	return root;
}

async function serve(
	home: string,
	entries: [string, string][],
): Promise<Orchestrator> {
	await writeFile(
		join(home, "config.json"),
		JSON.stringify({
			projects: entries.map(([name, root]) => ({ name, root })),
		}),
	);
	return boot({
		projects: (await loadConfig(home)).projects,
		log: silentLogger(),
		autostart: false,
		mfwHome: home,
	});
}

const audit = {
	begin: async () => 1,
	finish: async () => {},
	refuse: async () => {},
};

test("a token follows its project: not a name, not the next project under that name", async () => {
	const home = await temp("mfw-tok-home-");
	const auth = await AuthService.open(join(home, "auth.db"));
	closers.push(() => auth.close());
	await auth.setup(
		(await auth.beginFirstRun()) as string,
		"correct horse battery",
	);
	const [firstRoot, secondRoot] = [await repo(), await repo()];

	let o = await serve(home, [["a", firstRoot]]);
	const scopes = ["board:read"];
	const bound = await auth.createToken(
		{ name: "bound", scopes, project: "a" },
		{ projectRef: o.get("a").projectRef },
	);
	// As tokens were made before: a name and nothing else.
	const nameOnly = await auth.createToken({
		name: "name-only",
		scopes,
		project: "a",
	});

	const reach = async (token: string, project: string) => {
		const principal = await auth.authenticateToken(token);
		if (!principal) throw new Error("not authenticated");
		const api = createCallerFactory(appRouter)({
			orchestrator: o,
			principal,
			tokenAudit: audit,
		});
		return api.tasks.list({ project }).then(
			() => "ok",
			(e: { code?: string }) => e.code ?? "error",
		);
	};

	expect(await reach(bound.token, "a")).toBe("ok");
	expect(await reach(nameOnly.token, "a")).toBe("FORBIDDEN");
	await o.shutdown();

	// `a` is gone; a hand-edited `a ` is now the desk called `a`.
	o = await serve(home, [["a ", secondRoot]]);
	expect(o.list().map((s) => s.name)).toEqual(["a"]);
	expect(await reach(bound.token, "a")).toBe("FORBIDDEN");
	expect(await reach(nameOnly.token, "a")).toBe("FORBIDDEN");
	await o.shutdown();

	// The first is back under a rewritten name; the other now has `a`.
	o = await serve(home, [
		["a ", firstRoot],
		["a", secondRoot],
	]);
	closers.push(() => o.shutdown());
	const renamed = o.list().find((s) => s.root === firstRoot)?.name as string;
	expect(renamed).toBe("a-2");
	expect(await reach(bound.token, renamed)).toBe("ok");
	expect(await reach(bound.token, "a")).toBe("FORBIDDEN");
	expect(await reach(nameOnly.token, "a")).toBe("FORBIDDEN");
	expect(await reach(nameOnly.token, renamed)).toBe("FORBIDDEN");
});
