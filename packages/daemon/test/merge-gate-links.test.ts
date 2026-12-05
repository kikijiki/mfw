/**
 * The merge gate's committed links, followed as a program in the merged
 * checkout follows them: link after link, a `..` after a link going up from
 * where it leads, an absolute target from the root of the disk. A change to
 * what one of them reaches asks the owner. Everything is a throwaway
 * repository.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { removeTemps, temp } from "../../board-core/test/support/outside.ts";
import { repository } from "../../board-core/test/support/partial-clone.ts";
import { gitOk } from "../src/git.ts";
import { hostExecutedChange } from "../src/merge-gate.ts";

setDefaultTimeout(60_000);
afterEach(removeTemps);

type Files = Record<string, string>;
type Links = Record<string, string | Buffer>;

interface Repo {
	base: string;
	root: string;
}

const bytes = (path: string): Buffer => Buffer.from(path, "latin1");

/** A repository holding `files` and `links`; `{root}` in a text is its folder. */
async function repo(files: Files, links: Links = {}): Promise<Repo> {
	const base = await temp("mfw-gate-links-");
	const root = join(base, "project");
	const here = (text: string) => text.replaceAll("{root}", root);
	await repository(
		root,
		Object.fromEntries(
			Object.entries(files).map(([name, text]) => [name, here(text)]),
		),
	);
	for (const [name, target] of Object.entries(links)) {
		mkdirSync(dirname(join(root, name)), { recursive: true });
		symlinkSync(
			typeof target === "string" ? here(target) : target,
			join(root, name),
		);
	}
	await gitOk(["add", "-A"], root);
	await gitOk(["commit", "-qm", "links", "--allow-empty"], root);
	return { base, root };
}

/** What the gate holds of a commit that rewrites the files of `changes`. */
async function held(
	r: Repo,
	changes: Files,
	extra?: (path: string) => boolean,
): Promise<string[]> {
	const from = await gitOk(["rev-parse", "HEAD"], r.root);
	for (const [name, text] of Object.entries(changes)) {
		writeFileSync(join(r.root, name), text);
		await gitOk(["add", "-f", "--", name], r.root);
	}
	await gitOk(["commit", "-qm", "change"], r.root);
	const to = await gitOk(["rev-parse", "HEAD"], r.root);
	const change = await hostExecutedChange(r.root, from, to, extra);
	return change?.paths ?? [];
}

describe("a committed protected link is followed as the checkout follows it", () => {
	test("through a second link", async () => {
		const r = await repo(
			{ "scripts/real": "a\n" },
			{ ".envrc": "tools/one", "tools/one": "../scripts/real" },
		);
		expect(await held(r, { "scripts/real": "b\n" })).toEqual(["scripts/real"]);
	});

	test("with a `..` after a link going up from where the link leads", async () => {
		const r = await repo(
			{ "a/x": "a\n", "a/b/keep": "k\n", x: "decoy\n" },
			{ d: "a/b", ".envrc": "d/../x" },
		);
		expect(await held(r, { "a/x": "b\n" })).toEqual(["a/x"]);
	});

	test("through a linked folder", async () => {
		const r = await repo({ "a/x": "a\n" }, { d: "a", ".envrc": "d/x" });
		expect(await held(r, { "a/x": "b\n" })).toEqual(["a/x"]);
	});

	test("by an absolute target back into the project", async () => {
		const r = await repo(
			{ "scripts/run": "a\n" },
			{ ".envrc": "{root}/scripts/run" },
		);
		expect(await held(r, { "scripts/run": "b\n" })).toEqual(["scripts/run"]);
	});

	test("by way of a link outside the project", async () => {
		const r = await repo({ "scripts/run": "a\n" });
		symlinkSync(r.root, join(r.base, "alias"));
		symlinkSync(join(r.base, "alias/scripts/run"), join(r.root, ".envrc"));
		await gitOk(["add", "-A"], r.root);
		await gitOk(["commit", "-qm", "envrc"], r.root);
		expect(await held(r, { "scripts/run": "b\n" })).toEqual(["scripts/run"]);
	});

	test("to a name at the root that only begins with two dots", async () => {
		const r = await repo({ "..hidden": "a\n" }, { ".envrc": "..hidden" });
		expect(await held(r, { "..hidden": "b\n" })).toEqual(["..hidden"]);
	});

	test("through a link the checkout holds that git does not track", async () => {
		const r = await repo(
			{ "scripts/run": "a\n", ".gitignore": "build\n" },
			{ ".envrc": "build/run" },
		);
		symlinkSync("scripts", join(r.root, "build"));
		expect(await held(r, { "scripts/run": "b\n" })).toEqual(["scripts/run"]);
	});

	test("to a file the merge deletes", async () => {
		const r = await repo({ "scripts/run": "a\n" }, { ".envrc": "scripts/run" });
		const from = await gitOk(["rev-parse", "HEAD"], r.root);
		await gitOk(["rm", "-q", "scripts/run"], r.root);
		await gitOk(["commit", "-qm", "gone"], r.root);
		const change = await hostExecutedChange(r.root, from, "HEAD");
		expect(change?.paths).toEqual(["scripts/run"]);
	});

	test("through /proc, and then every change of the merge is held", async () => {
		const r = await repo(
			{ "scripts/run": "a\n", "README.md": "r\n" },
			{ ".envrc": "/proc/self/cwd/scripts/run" },
		);
		const from = await gitOk(["rev-parse", "HEAD"], r.root);
		writeFileSync(join(r.root, "README.md"), "changed\n");
		await gitOk(["commit", "-qam", "readme"], r.root);
		const change = await hostExecutedChange(r.root, from, "HEAD");
		expect(change?.paths).toEqual(["README.md"]);
		expect(change?.unfollowed).toEqual([".envrc"]);
	});

	test("where a link is only the way to a protected folder", async () => {
		const r = await repo(
			{ "cfg/mise/config.toml": "a\n", "ci/workflows/x.yml": "a\n" },
			{ ".config": "cfg", ".github": "ci" },
		);
		expect(
			await held(r, {
				"cfg/mise/config.toml": "b\n",
				"ci/workflows/x.yml": "b\n",
			}),
		).toEqual(["cfg/mise/config.toml", "ci/workflows/x.yml"]);
	});

	test("from inside a folder a protected link leads to", async () => {
		const r = await repo(
			{ "scripts/pc": "a\n", "tools/keep": "k\n" },
			{ ".husky": "tools", "tools/pre-commit": "../scripts/pc" },
		);
		expect(await held(r, { "scripts/pc": "b\n" })).toEqual(["scripts/pc"]);
	});

	test("from a path the project's own approval protects", async () => {
		const r = await repo(
			{ "lib/real.sh": "a\n" },
			{ "scripts/env.sh": "../lib/real.sh" },
		);
		expect(
			await held(r, { "lib/real.sh": "b\n" }, (p) => p === "scripts/env.sh"),
		).toEqual(["lib/real.sh"]);
	});

	test("from a package.json, whose commands are then judged", async () => {
		const manifest = (test: string, dep: string) =>
			JSON.stringify({ scripts: { test }, dependencies: { dep } });
		const r = await repo(
			{ "meta/pkg.json": manifest("a", "1") },
			{ "package.json": "meta/pkg.json" },
		);
		expect(await held(r, { "meta/pkg.json": manifest("a", "2") })).toEqual([]);
		expect(await held(r, { "meta/pkg.json": manifest("b", "2") })).toEqual([
			"meta/pkg.json",
		]);
	});

	test("by names compared byte for byte", async () => {
		const r = await repo({ keep: "k\n" }, { ".envrc": bytes("n\xff") });
		writeFileSync(bytes(`${r.root}/n\xff`), "a\n");
		writeFileSync(bytes(`${r.root}/n\xfe`), "a\n");
		await gitOk(["add", "-A"], r.root);
		await gitOk(["commit", "-qm", "odd"], r.root);
		const from = await gitOk(["rev-parse", "HEAD"], r.root);
		writeFileSync(bytes(`${r.root}/n\xfe`), "b\n");
		await gitOk(["commit", "-qam", "sibling"], r.root);
		expect(await hostExecutedChange(r.root, from, "HEAD")).toBeNull();
		const then = await gitOk(["rev-parse", "HEAD"], r.root);
		writeFileSync(bytes(`${r.root}/n\xff`), "b\n");
		await gitOk(["commit", "-qam", "target"], r.root);
		const change = await hostExecutedChange(r.root, then, "HEAD");
		expect(change?.paths).toHaveLength(1);
	});
});

describe("a repository the tree holds is followed the same way", () => {
	/** A folder git would take for a repository, borrowing `commondir`. */
	const bare = (commondir: string): Files => ({
		"v/HEAD": "ref: refs/heads/main\n",
		"v/commondir": `${commondir}\n`,
	});

	test("a commondir naming a folder of the project absolutely", async () => {
		const r = await repo({ ...bare("{root}/store"), "store/config": "a\n" });
		expect(await held(r, { "store/config": "b\n" })).toEqual(["store/config"]);
	});

	test("a commondir that goes up from a link", async () => {
		const r = await repo(
			{ ...bare("../l/../s"), "a/s/config": "a\n", "a/b/keep": "k\n" },
			{ l: "a/b" },
		);
		expect(await held(r, { "a/s/config": "b\n" })).toEqual(["a/s/config"]);
	});

	test("a commondir naming a root folder that begins with two dots", async () => {
		const r = await repo({ ...bare("../..s"), "..s/config": "a\n" });
		expect(await held(r, { "..s/config": "b\n" })).toEqual(["..s/config"]);
	});

	test("a commondir with a NUL after the line end, which git keeps", async () => {
		const r = await repo({ ...bare("../kept\n\0"), "kept\n/config": "a\n" });
		const from = await gitOk(["rev-parse", "HEAD"], r.root);
		writeFileSync(join(r.root, "kept\n/config"), "b\n");
		await gitOk(["commit", "-qam", "config"], r.root);
		const change = await hostExecutedChange(r.root, from, "HEAD");
		expect(change?.paths).toEqual(["kept\n/config"]);
		expect(change?.unfollowed).toBeUndefined();
	});

	test("a commondir through /proc, named as what could not be followed", async () => {
		const r = await repo({ ...bare("/proc/self/cwd/x"), "x/config": "a\n" });
		const from = await gitOk(["rev-parse", "HEAD"], r.root);
		writeFileSync(join(r.root, "x/config"), "b\n");
		await gitOk(["commit", "-qam", "config"], r.root);
		const change = await hostExecutedChange(r.root, from, "HEAD");
		expect(change?.unfollowed).toEqual(["v/commondir"]);
	});

	test("a commondir that is itself a link", async () => {
		const r = await repo(
			{
				"v/HEAD": "ref: refs/heads/main\n",
				named: "../s\n",
				"s/config": "a\n",
			},
			{ "v/commondir": "../named" },
		);
		expect(await held(r, { "s/config": "b\n" })).toEqual(["s/config"]);
	});

	test("a part of it that is a link", async () => {
		const r = await repo(
			{
				"v/HEAD": "ref: refs/heads/main\n",
				"v/objects/o": "o\n",
				"v/refs/r": "r\n",
				cfg: "a\n",
			},
			{ "v/config": "../cfg" },
		);
		expect(await held(r, { cfg: "b\n" })).toEqual(["cfg"]);
	});
});

describe("what could not be followed is named as the link that is there", () => {
	test("a looping link on the way to a protected folder", async () => {
		const r = await repo({ "README.md": "a\n" }, { ".github": ".github" });
		const from = await gitOk(["rev-parse", "HEAD"], r.root);
		writeFileSync(join(r.root, "README.md"), "b\n");
		await gitOk(["commit", "-qam", "readme"], r.root);
		const change = await hostExecutedChange(r.root, from, "HEAD");
		expect(change?.unfollowed).toEqual([".github"]);
	});
});

describe("ordinary links ask only for what they reach", () => {
	test("past a file in the way, whose own changes reach nothing", async () => {
		const r = await repo({ d: "a file\n" }, { ".envrc": "d/x" });
		expect(await held(r, { d: "still a file\n" })).toEqual([]);
	});

	test("inside the project, to a file or a folder", async () => {
		const r = await repo(
			{ "scripts/env": "a\n", "hooks/pc": "a\n", "README.md": "a\n" },
			{ ".envrc": "scripts/env", ".husky": "./hooks" },
		);
		expect(await held(r, { "README.md": "b\n" })).toEqual([]);
		expect(await held(r, { "hooks/pc": "b\n" })).toEqual(["hooks/pc"]);
	});

	test("to a place outside it, or dangling", async () => {
		const r = await repo(
			{ "README.md": "a\n" },
			{
				".envrc": "/etc/hostname",
				".npmrc": "../elsewhere/npmrc",
				".yarnrc": "missing/file",
				".config": "dotfiles",
			},
		);
		expect(await held(r, { "README.md": "b\n" })).toEqual([]);
	});

	test.each([
		["round in a loop", { justfile: "makefile", makefile: "justfile" }],
		["past something that cannot be looked up", { ".envrc": "x".repeat(300) }],
		[
			"from a package.json through /proc",
			{ "package.json": "/proc/self/cwd/p" },
		],
	])("one %s is not taken for nothing", async (_name, links) => {
		const r = await repo({ "README.md": "a\n" }, links as Links);
		expect(await held(r, { "README.md": "b\n" })).toEqual(["README.md"]);
	});

	test("one to the folder above the project holds every change", async () => {
		const r = await repo({ "README.md": "a\n" }, { ".husky": ".." });
		expect(await held(r, { "README.md": "b\n" })).toEqual(["README.md"]);
	});
});
