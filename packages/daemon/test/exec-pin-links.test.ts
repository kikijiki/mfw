/**
 * A pin names the files a command runs. Where the path as written reaches
 * another file for the program that runs it than for mfw, arming refuses. A
 * canary file shows which file would run; everything is a throwaway folder.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, symlinkSync } from "node:fs";
import { chmod, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
	put,
	removeTemps,
	temp,
} from "../../board-core/test/support/outside.ts";
import { repository } from "../../board-core/test/support/partial-clone.ts";
import {
	buildExecPin,
	type ExecPin,
	verifyExecPin,
} from "../src/containment/exec-pin.ts";
import { gitOk } from "../src/git.ts";

setDefaultTimeout(60_000);
const home = process.cwd();
afterEach(async () => {
	process.chdir(home);
	await removeTemps();
});

const PATH = `${dirname(process.execPath)}:${process.env.PATH ?? ""}`;

async function repo(
	files: Record<string, string>,
	links: Record<string, string> = {},
) {
	const base = await temp("mfw-pin-links-");
	const root = await repository(join(base, "project"), files);
	for (const [name, target] of Object.entries(links)) {
		mkdirSync(dirname(join(root, name)), { recursive: true });
		symlinkSync(target.replaceAll("{base}", base), join(root, name));
	}
	for (const name of Object.keys(files)) {
		if (files[name]?.startsWith("#!")) await chmod(join(root, name), 0o755);
	}
	await gitOk(["add", "-A"], root);
	await gitOk(["commit", "-qm", "more", "--allow-empty"], root);
	/** Where mfw runs: a folder of its own, with harmless files of those names. */
	const mfw = join(base, "mfw-cwd");
	await put(mfw, {
		"tools/interp": "#!/bin/sh\n",
		"scripts/x.sh": "#!/bin/sh\n",
		"lib.sh": "A=1\n",
		"manifest.json": '{"scripts":{}}\n',
	});
	chmodSync(join(mfw, "tools/interp"), 0o755);
	chmodSync(join(mfw, "scripts/x.sh"), 0o755);
	process.chdir(mfw);
	return { base, root };
}

const arm = (root: string, run: string) =>
	buildExecPin({ root, run, pathVar: PATH });

async function refused(root: string, run: string) {
	const r = await arm(root, run);
	if (r.ok) {
		throw new Error(
			`armed ${run}: ${JSON.stringify({ files: r.pin.files.map((f) => f.path), external: r.pin.external.map((x) => x.real) })}`,
		);
	}
	return `${r.code}: ${r.reason}. ${r.fix}`;
}

describe("a command that goes through /proc is not pinned", () => {
	test("as a shebang interpreter", async () => {
		const r = await repo({
			"deploy.sh": "#!/proc/self/cwd/tools/interp\n",
			"tools/interp": "#!/bin/sh\n",
		});
		expect(await refused(r.root, "./deploy.sh")).toContain("/proc");
	});

	test("as the command itself", async () => {
		const r = await repo({ "scripts/x.sh": "#!/bin/sh\necho repo\n" });
		expect(await refused(r.root, "/proc/self/cwd/scripts/x.sh")).toContain(
			"/proc",
		);
	});

	test("as a folder it changes to", async () => {
		const r = await repo({ "scripts/x.sh": "#!/bin/sh\necho repo\n" });
		expect(
			await refused(r.root, "cd /proc/self/cwd && scripts/x.sh"),
		).toContain("/proc");
	});

	test("as a script a shell or runner is given", async () => {
		const r = await repo({ "scripts/x.sh": "echo repo\n" });
		for (const run of [
			"bash /proc/self/cwd/scripts/x.sh",
			"bun /proc/self/cwd/scripts/x.sh",
		]) {
			expect(await refused(r.root, run)).toContain("/proc");
		}
	});

	test("as a file a script sources", async () => {
		const r = await repo({
			"deploy.sh": "#!/bin/sh\n. /proc/self/cwd/missing-here.sh\n",
			"missing-here.sh": "echo repo\n",
		});
		expect(await refused(r.root, "./deploy.sh")).toContain("/proc");
	});

	test("as a linked package.json", async () => {
		const r = await repo(
			{ "real.json": '{"scripts":{"go":"echo repo"}}\n' },
			{ "package.json": "/proc/self/cwd/manifest.json" },
		);
		expect(await refused(r.root, "bun run go")).toContain("symlink");
	});

	test("as a link on the way to an interpreter outside the project", async () => {
		const r = await repo({ "deploy.sh": "#!/bin/sh\n" });
		symlinkSync("/proc/self/cwd/tools", join(r.base, "tools"));
		await writeFile(join(r.root, "deploy.sh"), `#!${r.base}/tools/interp\n`);
		await gitOk(["commit", "-qam", "shebang"], r.root);
		expect(await refused(r.root, "./deploy.sh")).toContain("/proc");
	});
});

describe("a `..` after a link is not pinned", () => {
	const files = {
		"tools/x.sh": "echo checked\n",
		"sub/x.sh": "echo run\n",
		"sub/dir/keep": "k\n",
	};
	const links = { "tools/l": "../sub/dir" };

	test("what runs is not what the written path collapses to", async () => {
		const r = await repo(files, links);
		const ran = Bun.spawnSync(["sh", "-c", "sh tools/l/../x.sh"], {
			cwd: r.root,
		});
		expect(ran.stdout.toString()).toBe("run\n");
		for (const run of [
			"true && bash tools/l/../x.sh",
			"cd tools/l && bash ../x.sh",
			"tools/l/../x.sh",
			"bun tools/l/../x.sh",
		]) {
			expect(await refused(r.root, run)).toContain("..");
		}
	});

	test("in a script's own source line and in a shebang", async () => {
		const r = await repo(
			{
				...files,
				"a.sh": "#!/bin/sh\n. tools/l/../x.sh\n",
				"b.sh": "#!{here}/tools/l/../x.sh\n",
			},
			links,
		);
		await writeFile(join(r.root, "b.sh"), `#!${r.root}/tools/l/../x.sh\n`);
		await gitOk(["commit", "-qam", "shebang"], r.root);
		expect(await refused(r.root, "./a.sh")).toContain("..");
		expect(await refused(r.root, "./b.sh")).toContain("..");
	});

	test("nor one from a folder that the commit holds as a link", async () => {
		const r = await repo(files, links);
		// The work tree has a real folder where the armed commit has the link.
		Bun.spawnSync(["sh", "-c", "rm tools/l && mkdir tools/l"], { cwd: r.root });
		expect(await refused(r.root, "true && bash tools/l/../x.sh")).toContain(
			"tools/l",
		);
	});

	test("outside the project either", async () => {
		const r = await repo({ "deploy.sh": "#!/bin/sh\n" });
		await put(r.base, { "v/one/keep": "k\n", "v/tool": "#!/bin/sh\n" });
		symlinkSync("v/one", join(r.base, "cur"));
		expect(await refused(r.root, `${r.base}/cur/../tool`)).toContain("..");
	});
});

describe("an interpreter outside the project is followed as it is run", () => {
	test("a backslash in its path is refused, not read as another folder", async () => {
		const r = await repo({ "deploy.sh": "#!/bin/sh\n" });
		await put(r.base, {
			"a\\b/interp": "#!/bin/sh\necho literal\n",
			"a/b/interp": "#!/bin/sh\necho other\n",
		});
		expect(await refused(r.root, `'${r.base}/a\\b/interp'`)).toContain(
			"backslash",
		);
	});

	test("one that was pinned through /proc no longer verifies", async () => {
		const r = await repo({ "deploy.sh": "#!/bin/sh\n" });
		const armed = await arm(r.root, "./deploy.sh");
		if (!armed.ok) throw new Error(armed.reason);
		const interp = join(process.cwd(), "tools/interp");
		const pin: ExecPin = {
			...armed.pin,
			external: [
				{ path: "/proc/self/cwd/tools/interp", real: interp, sha256: null },
			],
		};
		const verified = await verifyExecPin(pin, { root: r.root });
		expect(verified.ok).toBe(false);
		expect(!verified.ok && verified.reason).toContain("/proc");
	});
});

describe("only a proven absence is nothing there", () => {
	/** A folder outside the project that may not be searched. */
	async function shut(base: string): Promise<string> {
		await put(base, { "shut/in/lib.sh": "A=1\n" });
		chmodSync(join(base, "shut"), 0);
		return join(base, "shut/in/lib.sh");
	}

	test.each([
		["a file a script sources", (lib: string) => `#!/bin/sh\n. ${lib}\n`, ""],
		["the interpreter", (lib: string) => `#!${lib}\n`, ""],
		["a script a shell is given", () => "#!/bin/sh\n", "bash"],
	])("%s that cannot be looked at refuses", async (_name, script, runner) => {
		const r = await repo({ "deploy.sh": "#!/bin/sh\n" });
		const lib = await shut(r.base);
		try {
			await writeFile(join(r.root, "deploy.sh"), script(lib));
			await gitOk(["commit", "-qam", "script", "--allow-empty"], r.root);
			const said = await refused(
				r.root,
				runner ? `${runner} ${lib}` : "./deploy.sh",
			);
			expect(said).toMatch(/cannot (be looked at|be pinned)/);
			expect(said).toContain("EACCES");
		} finally {
			chmodSync(join(r.base, "shut"), 0o755);
		}
	});

	test("a file in the way is nothing there, for every program alike", async () => {
		const r = await repo({ "deploy.sh": "#!/bin/sh\n. deploy.sh/gone.sh\n" });
		await put(r.base, { v: "a file\n" });
		const armed = await arm(
			r.root,
			`cat deploy.sh/x ${r.base}/v/x && echo deploy.sh/y && ./deploy.sh`,
		);
		if (!armed.ok) throw new Error(armed.reason);
		expect(armed.pin.files.map((f) => f.path)).toEqual(["deploy.sh"]);
		expect(await refused(r.root, "bash deploy.sh/x")).toContain(
			"does not exist",
		);
		expect(await refused(r.root, `${r.base}/v/x`)).toContain("does not exist");
	});

	test("a loop on the way is said to be one, with a fix that fits", async () => {
		const r = await repo({ "deploy.sh": "#!/bin/sh\n" });
		symlinkSync("round", join(r.base, "round"));
		const said = await refused(r.root, `bash ${r.base}/round/x`);
		expect(said).toContain("ELOOP");
		expect(said).toContain("Mend what stands on the way");
		expect(await refused(r.root, `${r.base}/round/x`)).toContain(
			"go round in a loop",
		);
	});

	test("a word longer than any name is still only a word", async () => {
		const r = await repo({ "deploy.sh": "#!/bin/sh\n" });
		const armed = await arm(r.root, `echo ${"a".repeat(300)} && ./deploy.sh`);
		expect(armed.ok).toBe(true);
	});

	/** A path of short names, longer in all than any system call takes. */
	const LONG = `./${"a/".repeat(20_000)}x`;

	test.each([
		["sourced by a script", "./deploy.sh", `#!/bin/sh\n. ${LONG}\n`],
		["gone into", `cd ${LONG} && ./deploy.sh`, "#!/bin/sh\n"],
		["given to a command", `echo ${LONG} && ./deploy.sh`, "#!/bin/sh\n"],
		["run", LONG, "#!/bin/sh\n"],
	])("a path too long to follow is refused as that, briefly: %s", async (_name, run, script) => {
		const r = await repo({ "deploy.sh": script });
		const began = performance.now();
		const said = await refused(r.root, run);
		// Following it name by name took most of a second.
		expect(performance.now() - began).toBeLessThan(5_000);
		expect(said).toContain("longer than any system call takes");
		expect(said).toContain("shorter path");
		expect(said).not.toMatch(/permission|loop/);
		expect(said.length).toBeLessThan(700);
		const full = await arm(r.root, run);
		expect(!full.ok && (full.path?.length ?? 0)).toBeLessThan(250);
	});
});

describe("ordinary commands are pinned as before", () => {
	test("through the owner's own link outside, and `..` after real folders", async () => {
		const r = await repo(
			{
				"scripts/sub/keep": "k\n",
				"scripts/deploy.sh": "#!/bin/sh\n. sub/../lib.sh\necho ok\n",
				"scripts/lib.sh": "A=1\n",
			},
			{},
		);
		await put(r.base, { "v1/tool": "#!/bin/sh\n" });
		chmodSync(join(r.base, "v1/tool"), 0o755);
		symlinkSync("v1", join(r.base, "current"));
		const armed = await arm(
			r.root,
			`cd scripts/sub && ../deploy.sh && ${r.base}/current/tool`,
		);
		if (!armed.ok) throw new Error(armed.reason);
		expect(armed.pin.files.map((f) => f.path)).toEqual([
			"scripts/deploy.sh",
			"scripts/lib.sh",
		]);
		expect(armed.pin.external.map((x) => x.real)).toContain(
			join(r.base, "v1/tool"),
		);
		expect(readFileSync(join(r.base, "v1/tool"), "utf8")).toBe("#!/bin/sh\n");
	});
});
