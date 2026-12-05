/**
 * What an environment approval covers when a folder of the commit is a link.
 * The env-build sandbox holds the commit at `/work` and follows such a link as
 * any program there does, so a file reached that way is read although no file
 * of that name is in the commit.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { deflateSync } from "node:zlib";
import { removeTemps, temp } from "../../board-core/test/support/outside.ts";
import { repository } from "../../board-core/test/support/partial-clone.ts";
import { buildDevEnv } from "../src/containment/dev-env-cache.ts";
import { rootNamedPaths } from "../src/containment/dev-env-plan.ts";
import {
	detectEnvSource,
	hashCommitFiles,
} from "../src/containment/dev-env-sources.ts";
import {
	allowEnv,
	EnvTrustStore,
	envStatusAt,
	proposeApproval,
} from "../src/containment/dev-env-trust.ts";
import { gitOk } from "../src/git.ts";
import { hostExecutedChange } from "../src/merge-gate.ts";

setDefaultTimeout(60_000);
afterEach(removeTemps);

async function repo(
	files: Record<string, string>,
	links: Record<string, string> = {},
) {
	const base = await temp("mfw-env-links-");
	const root = await repository(join(base, "project"), files);
	for (const [name, target] of Object.entries(links)) {
		mkdirSync(dirname(join(root, name)), { recursive: true });
		symlinkSync(target, join(root, name));
	}
	await gitOk(["add", "-A"], root);
	await gitOk(["commit", "-qm", "links", "--allow-empty"], root);
	return { base, root, commit: await gitOk(["rev-parse", "HEAD"], root) };
}

const paths = (files: { path: string }[]) => files.map((f) => f.path);

describe("an environment file under a linked folder", () => {
	test.each([
		["a relative link", "cfg"],
		["a link back into the sandbox's tree", "/work/cfg"],
		["a link through /proc", "/proc/self/cwd/cfg"],
		["a second link", "hop"],
		["a `..` after a link", "deep/er/../cfg"],
	])("is refused, not left out of the approval: %s", async (_name, target) => {
		const r = await repo(
			{
				"mise.toml": "[tools]\n",
				"cfg/mise.toml": "[env]\nA = '1'\n",
				"x/y/keep": "k\n",
				"x/cfg/mise.toml": "[env]\nB = '1'\n",
			},
			{ ".config": target, hop: "cfg", "deep/er": "../x/y" },
		);
		await expect(detectEnvSource(r.root, r.commit)).rejects.toThrow(
			/\.config\/mise\.toml.*(through|past) the link/s,
		);
	});

	test("is refused where the link goes round in a loop, and called that", async () => {
		const r = await repo(
			{ "mise.toml": "[tools]\n" },
			{ ".config": ".config" },
		);
		const said = await detectEnvSource(r.root, r.commit).catch((x) => x);
		expect(said.message).toMatch(/cannot be followed past the link \.config/);
		expect(said.message).toContain("loop");
		expect(said.fix).toContain("commit");
	});

	test.each([
		["names a file", "README.md"],
		["goes on past a file", "README.md/cfg"],
		["goes up from a missing name", "nowhere/../cfg"],
		["goes up from a file", "README.md/../cfg"],
	])("is nothing where the linked folder %s", async (_name, target) => {
		const r = await repo(
			{
				"mise.toml": "[tools]\n",
				"README.md": "r\n",
				"cfg/mise.toml": "[env]\n",
				".envrc": "source .config/mise.toml\n",
			},
			{ ".config": target },
		);
		expect(paths((await detectEnvSource(r.root, r.commit)).files)).toEqual([
			".envrc",
			"mise.toml",
		]);
		expect(await rootNamedPaths(r.root, r.commit)).toEqual([]);
		expect(
			await hashCommitFiles(r.root, r.commit, [".config/mise.toml"], {
				through: "follow",
			}),
		).toEqual([]);
	});

	test("two folders down", async () => {
		const r = await repo(
			{ "cfg/config.toml": "[env]\n", ".config/keep": "k\n" },
			{ ".config/mise": "../cfg" },
		);
		await expect(detectEnvSource(r.root, r.commit)).rejects.toThrow(
			/\.config\/mise\/config\.toml/,
		);
	});

	test("a linked folder that holds no environment file stays ordinary", async () => {
		const r = await repo(
			{ "mise.toml": "[tools]\n", "dotfiles/other": "o\n" },
			{ ".config": "dotfiles", ".mise": "nowhere", mise: "/etc" },
		);
		expect(paths((await detectEnvSource(r.root, r.commit)).files)).toEqual([
			"mise.toml",
		]);
	});
});

describe("a file the evaluation watched through a linked folder", () => {
	test("is recorded as the file it is", async () => {
		const r = await repo(
			{ ".envrc": "source_env lib/x.sh\n", "tools/x.sh": "export A=1\n" },
			{ lib: "tools" },
		);
		const mfwHome = join(r.base, "mfw");
		mkdirSync(mfwHome);
		const store = new EnvTrustStore(mfwHome);
		const record = await allowEnv(store, {
			project: "p",
			root: r.root,
			commit: r.commit,
			setting: "auto",
			config: undefined,
			via: "cli",
		});
		const watches = deflateSync(
			Buffer.from(JSON.stringify([{ path: "/work/lib/x.sh", exists: true }])),
		).toString("base64url");
		await buildDevEnv({
			mfwHome,
			root: r.root,
			stateDir: join(r.root, ".mfw"),
			record,
			config: undefined,
			store,
			run: async () => ({
				ok: true,
				output: Buffer.from(JSON.stringify({ DIRENV_WATCHES: watches })),
				log: "",
				egress: null,
				sandboxPath: [],
				sandboxEnv: {},
			}),
			closure: () => ({ method: "nix-store", paths: [] }),
			gcRoots: async () => true,
		});
		expect(paths(store.read(r.root)?.discovered ?? [])).toEqual(["tools/x.sh"]);
	});

	test("is only absent where nothing asks for it to be followed", async () => {
		const r = await repo({ "tools/x.sh": "x\n" }, { lib: "tools" });
		expect(await hashCommitFiles(r.root, r.commit, ["lib/x.sh"])).toEqual([]);
	});
});

/** What `allow`, the card's proposal and the status each say of a repository. */
async function judged(r: { base: string; root: string; commit: string }) {
	const mfwHome = join(r.base, "mfw");
	mkdirSync(mfwHome, { recursive: true });
	const store = new EnvTrustStore(mfwHome);
	const at = {
		root: r.root,
		commit: r.commit,
		setting: "auto" as const,
		config: undefined,
	};
	const status = await envStatusAt({ store, ...at });
	const proposed = await proposeApproval({ project: "p", ...at });
	const allowed = await allowEnv(store, {
		project: "p",
		via: "cli",
		...at,
	}).then(
		(record) => record,
		(e: Error) => e,
	);
	return { status, proposed: proposed.detection, allowed, store };
}

const REAL = { "real/x.sh": "export A=1\n", "cfg/config.toml": "[env]\n" };

describe("a way out of the sandbox's tree and back", () => {
	test.each([
		["a written path", "/tmp/../work/real/x.sh", {}],
		["a written path from the tree's top", "../tmp/../work/real/x.sh", {}],
		["a link that goes there", "lib/x.sh", { lib: "/tmp/../work/real" }],
		[
			"a relative link that goes there",
			"lib/x.sh",
			{ lib: "../tmp/../work/real" },
		],
		[
			"a `..` after a link that left",
			"lib/../real/x.sh",
			{ lib: "/nix/store/none" },
		],
		[
			"a link, then a second",
			"hop/x.sh",
			{ hop: "lib", lib: "/scratch/../work/real" },
		],
		[
			"a written path through the process's own folder",
			"/proc/self/cwd/real/x.sh",
			{},
		],
		["a written path through its root", "/proc/1/root/work/real/x.sh", {}],
		["a written path through a descriptor", "/dev/fd/3/real/x.sh", {}],
		[
			"a link through the process's own folder",
			"lib/x.sh",
			{ lib: "/proc/self/cwd/real" },
		],
		[
			"a link by the tree's own name to one of those",
			"lib/x.sh",
			{ lib: "/work/hop", hop: "/proc/self/cwd/real" },
		],
		[
			"a path through /tmp then /proc and back",
			"/tmp/../proc/self/cwd/../work/real/x.sh",
			{},
		],
		[
			"a path through /dev then /proc and back",
			"/dev/../proc/self/cwd/../work/real/x.sh",
			{},
		],
		[
			"a link through /tmp then /proc and back",
			"./lib/x.sh",
			{ lib: "/tmp/../proc/self/cwd/../work/real" },
		],
		["a path below /dev/stdin", "/dev/stdin/x.sh", {}],
		["a path below /dev/stdout", "/dev/stdout/x.sh", {}],
		["a path below /dev/stderr", "/dev/stderr/x.sh", {}],
		["a link to /dev/stdin", "./lib/x.sh", { lib: "/dev/stdin" }],
		["a climb out of /proc/cpuinfo", "/proc/cpuinfo/../self/cwd", {}],
	])("leaves no approval to give: %s", async (_name, word, links) => {
		const r = await repo(
			{ ".envrc": `source ${word}\n`, ...REAL },
			links as Record<string, string>,
		);
		const said = await judged(r);
		for (const d of [said.status, said.proposed]) {
			const kind = "state" in d ? d.state : d.kind;
			expect(kind).toBe("unsupported");
			expect("reason" in d ? d.reason : "").toContain("cannot follow");
			expect("fix" in d ? d.fix : "").toContain("commit");
		}
		expect(said.allowed).toBeInstanceOf(Error);
		expect(said.store.read(r.root)).toBeNull();
	});

	test("is refused for an environment file too", async () => {
		const r = await repo(
			{ "mise.toml": "[tools]\n", ...REAL },
			{ ".mise": "../tmp/../work/cfg" },
		);
		await expect(detectEnvSource(r.root, r.commit)).rejects.toThrow(
			/\.mise\/config\.toml.*past the link \.mise/s,
		);
	});

	test.each([
		["a store path", "tool/bin/x", { tool: "/nix/store/none-tool" }],
		["a system path", "lib/x", { lib: "/usr/lib" }],
		["a relative way out", "up/x", { up: "../../elsewhere" }],
		["a `..` before anything outside", "../../elsewhere/x", {}],
		["a `..` at the root of the disk", "/../../usr/x", {}],
		[
			"up from the tree and back by its own name",
			"/work/../work/real/x.sh",
			{},
		],
		["a file the kernel gives every process", "/proc/cpuinfo", {}],
		[
			"the standard streams",
			"/dev/stderr /dev/null /proc/self/fd/2 /proc/self/cwd",
			{},
		],
		["a loop", "lib/x", { lib: "lib" }],
		[
			"words no system call could take",
			`/tmp/${"a".repeat(300)}/../work/real/x.sh`,
			{},
		],
	])("is not found in an ordinary file: %s", async (_name, word, links) => {
		const r = await repo(
			{ ".envrc": `echo ${word}\n`, ...REAL },
			links as Record<string, string>,
		);
		const said = await judged(r);
		expect(said.proposed.kind).toBe("direnv");
		expect(said.allowed).not.toBeInstanceOf(Error);
	});

	test("covers what is reached without leaving the tree for good", async () => {
		const r = await repo(
			{ ".envrc": "source /work/../work/lib/x.sh\n", ...REAL },
			{ lib: "real" },
		);
		expect(await rootNamedPaths(r.root, r.commit)).toEqual(["real/x.sh"]);
	});
});

describe("a link of the commit that goes by way of a submodule", () => {
	test("is followed through it as through a folder", async () => {
		const r = await repo(
			{ ".envrc": "source lib/x.sh\n", "real/x.sh": "x\n" },
			{ lib: "sub/../real" },
		);
		await gitOk(
			["update-index", "--add", "--cacheinfo", `160000,${r.commit},sub`],
			r.root,
		);
		await gitOk(["commit", "-qm", "submodule"], r.root);
		const commit = await gitOk(["rev-parse", "HEAD"], r.root);
		// A checkout holds a folder there, so the `..` after it goes up from it.
		expect(await rootNamedPaths(r.root, commit)).toEqual(["real/x.sh"]);
	});
});

describe("a path a root environment file names through a link that goes round", () => {
	test("protects the link itself", async () => {
		const r = await repo(
			{ ".envrc": "source lib/x.sh\ncat /proc/cpuinfo\n" },
			{ lib: "lib" },
		);
		expect(await rootNamedPaths(r.root, r.commit)).toEqual(["lib"]);
	});
	test("a loop reached via /work/ still protects the link itself", async () => {
		const r = await repo(
			{ ".envrc": "source /work/lib/x.sh\n" },
			{ lib: "lib" },
		);
		expect(await rootNamedPaths(r.root, r.commit)).toEqual(["lib"]);
	});
});

describe("paths normalized even with zero symlinks, and drift when a referenced file changes", () => {
	test.each<[string, string, Record<string, string>]>([
		["absolute /work path with no links", ". /work/real/x.sh\n", {}],
		["internal dot segment with no links", ". ./real/./x.sh\n", {}],
		["double slash with no links", ". ./real//x.sh\n", {}],
		["repeated leading dot-slash with no links", ". ././real/x.sh\n", {}],
		[
			"absolute /work path with an unrelated link",
			". /work/real/x.sh\n",
			{ other: "real" },
		],
	])("records, drifts and holds merge on edit: %s", async (_name, envrc, links) => {
		const r = await repo(
			{
				".envrc": envrc,
				"real/x.sh": "export FROM_LINKED=one\n",
				"README.md": "hi\n",
			},
			links,
		);
		const mfwHome = join(r.base, "mfw");
		mkdirSync(mfwHome, { recursive: true });
		const store = new EnvTrustStore(mfwHome);
		const record = await allowEnv(store, {
			project: "p",
			root: r.root,
			commit: r.commit,
			setting: "auto",
			config: undefined,
			via: "cli",
		});
		expect(record.referenced).toEqual(["real/x.sh"]);

		// An unrelated file edit stays approved.
		writeFileSync(join(r.root, "README.md"), "bye\n");
		await gitOk(["commit", "-qam", "readme"], r.root);
		const harmless = await gitOk(["rev-parse", "HEAD"], r.root);
		expect(
			(
				await envStatusAt({
					store,
					root: r.root,
					commit: harmless,
					setting: "auto",
					config: undefined,
				})
			).state,
		).toBe("approved");

		// Editing the referenced file drifts the environment and is held at merge.
		writeFileSync(join(r.root, "real/x.sh"), "export FROM_LINKED=two\n");
		await gitOk(["commit", "-qam", "edit referenced"], r.root);
		const next = await gitOk(["rev-parse", "HEAD"], r.root);
		const status = await envStatusAt({
			store,
			root: r.root,
			commit: next,
			setting: "auto",
			config: undefined,
		});
		expect(status.state).toBe("drifted");
		expect(status.state === "drifted" && status.changed).toContain("real/x.sh");
		const held = await hostExecutedChange(
			r.root,
			harmless,
			next,
			(await import("../src/containment/dev-env-trust.ts")).envProtection(
				record,
			),
		);
		expect(held?.paths).toEqual(["real/x.sh"]);
	});

	test("retargeting a sourced link drifts even when the old target and .envrc are untouched", async () => {
		const r = await repo(
			{
				".envrc": ". ./lib/x.sh\n",
				"real/x.sh": "export A=1\n",
				"evil/x.sh": "export A=2\n",
			},
			{ lib: "real" },
		);
		const mfwHome = join(r.base, "mfw");
		mkdirSync(mfwHome, { recursive: true });
		const store = new EnvTrustStore(mfwHome);
		await allowEnv(store, {
			project: "p",
			root: r.root,
			commit: r.commit,
			setting: "auto",
			config: undefined,
			via: "cli",
		});
		const { rmSync } = await import("node:fs");
		rmSync(join(r.root, "lib"));
		symlinkSync("evil", join(r.root, "lib"));
		await gitOk(["add", "-A"], r.root);
		await gitOk(["commit", "-qm", "retarget"], r.root);
		const next = await gitOk(["rev-parse", "HEAD"], r.root);
		const status = await envStatusAt({
			store,
			root: r.root,
			commit: next,
			setting: "auto",
			config: undefined,
		});
		expect(status.state).toBe("drifted");
		expect(status.state === "drifted" && status.changed).toContain("evil/x.sh");
	});
});

describe("a path a root environment file names", () => {
	test("is protected as what it leads to", async () => {
		const r = await repo(
			{
				".envrc":
					"source lib/x.sh\nsource scripts/env.sh\nsource lib/../tools/y.sh\n",
				"tools/x.sh": "x\n",
				"tools/y.sh": "y\n",
				"real/env.sh": "e\n",
			},
			{ lib: "tools", "scripts/env.sh": "../real/env.sh" },
		);
		expect(await rootNamedPaths(r.root, r.commit)).toEqual([
			"real/env.sh",
			"scripts/env.sh",
			"tools/x.sh",
			"tools/y.sh",
		]);
	});
});
