/**
 * The file and docs viewers show the file a name leads to, as any program that
 * follows the same links would find it, or say why they do not. Throwaway
 * folders only.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { errorText, treeFiles } from "@mfw/board-core";
import { openProjectDb, type ProjectDbHandle } from "@mfw/db/client";
import { EventBus } from "@mfw/db/eventlog";
import { removeTemps, temp } from "../../board-core/test/support/outside.ts";
import { repository } from "../../board-core/test/support/partial-clone.ts";
import { DocsService } from "../src/docs.ts";
import { silentLogger } from "../src/log.ts";
import { RunRegistry } from "../src/run-registry.ts";
import {
	NotFoundError,
	PathEscapeError,
	WorkspaceService,
} from "../src/workspace.ts";

setDefaultTimeout(60_000);
const home = process.cwd();
const open: ProjectDbHandle[] = [];
afterEach(async () => {
	process.chdir(home);
	for (const h of open.splice(0)) await h.close?.();
	await removeTemps();
});

const bytes = (path: string) => Buffer.from(path, "latin1");

async function project(files: Record<string, string>) {
	const base = await temp("mfw-view-links-");
	const root = await repository(join(base, "project"), files);
	const handle = await openProjectDb(join(root, ".mfw"));
	open.push(handle);
	const ws = new WorkspaceService({
		root,
		registry: new RunRegistry({
			handle,
			bus: new EventBus(),
			runsDir: join(root, ".mfw", "runs"),
		}),
	});
	const link = (name: string, target: string | Buffer) => {
		mkdirSync(dirname(join(root, name)), { recursive: true });
		symlinkSync(target, join(root, name));
	};
	return { base, root, ws, link };
}

const text = async (ws: WorkspaceService, path: string) =>
	(await ws.readFile({ path })).text;

describe("the file viewer", () => {
	test("reads a name that holds a backslash as that name", async () => {
		const p = await project({ "a/b": "the folder's\n", "a\\b": "its own\n" });
		expect(await text(p.ws, "a\\b")).toBe("its own\n");
		p.link("l", "a\\b");
		expect(await text(p.ws, "l")).toBe("its own\n");
	});

	test("refuses a link whose target is no text, with no look-alike read", async () => {
		const p = await project({ "n�": "look-alike\n" });
		writeFileSync(bytes(`${p.root}/n\xff`), "the target\n");
		p.link("l", bytes("n\xff"));
		await expect(text(p.ws, "l")).rejects.toThrow(/not valid Unicode/);
	});

	test("refuses a link through /proc, which is another file to each reader", async () => {
		const p = await project({ "sub/f": "from sub\n", f: "from the top\n" });
		p.link("l", "/proc/self/cwd/f");
		process.chdir(join(p.root, "sub"));
		await expect(text(p.ws, "l")).rejects.toThrow(/\/proc or \/dev\/fd/);
		const listed = (await p.ws.listDir({})).entries.find((e) => e.name === "l");
		expect(listed?.escapes).toBe(true);
	});

	test("shows nothing for a link no program can follow", async () => {
		const p = await project({ x: "x\n" });
		p.link("l", "nowhere/../x");
		await expect(text(p.ws, "l")).rejects.toThrow(NotFoundError);
		p.link("m", "x/../x");
		await expect(text(p.ws, "m")).rejects.toThrow(NotFoundError);
	});

	test("calls no path missing that it could not look at", async () => {
		const p = await project({ "shut/in/f": "f\n" });
		chmodSync(join(p.root, "shut"), 0);
		try {
			const said = await text(p.ws, "shut/in/f").catch((e) => errorText(e));
			expect(said).toContain("could not read something there");
			expect(said).toContain("make it readable");
			expect(said).toContain("EACCES");
		} finally {
			chmodSync(join(p.root, "shut"), 0o755);
		}
	});

	test("keeps following ordinary links, and refusing those that leave", async () => {
		const p = await project({ "deep/x": "deep\n", x: "top\n" });
		p.link("dl", "deep/sub");
		mkdirSync(join(p.root, "deep/sub"));
		p.link("up", "dl/../x");
		p.link("two", "up");
		p.link("abs", join(p.root, "x"));
		p.link("out", "../outside");
		writeFileSync(join(p.base, "outside"), "SECRET\n");
		expect(await text(p.ws, "two")).toBe("deep\n");
		expect(await text(p.ws, "abs")).toBe("top\n");
		await expect(text(p.ws, "out")).rejects.toThrow(PathEscapeError);
		p.link("gone", "../not-there");
		await expect(text(p.ws, "gone")).rejects.toThrow(NotFoundError);
		p.link("round", "round");
		await expect(text(p.ws, "round")).rejects.toThrow();
		await expect(text(p.ws, "missing")).rejects.toThrow(NotFoundError);
	});
});

describe("the guard the viewers and the docs read through", () => {
	test("does not read a look-alike of a link's target", async () => {
		const p = await project({ "n�": "look-alike\n" });
		writeFileSync(bytes(`${p.root}/n\xff`), "the target\n");
		p.link("l", bytes("n\xff"));
		await expect(treeFiles(p.root).readText("l")).rejects.toThrow(
			/not valid Unicode/,
		);
		expect(() => treeFiles(p.root).checkSync("l")).toThrow(/not valid Unicode/);
	});

	test("follows nothing past a missing name or a file", async () => {
		const p = await project({ x: "x\n" });
		p.link("l", "nowhere/../x");
		p.link("m", "x/../x");
		for (const name of ["l", "m"]) {
			expect(await treeFiles(p.root).readTextIfPresent(name)).toBeNull();
		}
		p.link("new", "made/later");
		await treeFiles(p.root).writeAtomic("new", "made\n", { parents: true });
		expect(await treeFiles(p.root).readText("made/later")).toBe("made\n");
	});

	test("gives a looping document a way out that fits it", async () => {
		const p = await project({ "docs/top.md": "# Top\n" });
		p.link("docs/round.md", "round.md");
		const docs = new DocsService({
			repoRoot: p.root,
			boardDir: join(p.root, "board"),
			stateDir: join(p.root, ".mfw"),
			taskKey: "T",
			log: silentLogger(),
			configured: async () => [{ id: "d", label: "Docs", path: "docs" }],
			save: async () => {},
		});
		const said = await docs.read("d", "round.md").catch((e) => errorText(e));
		expect(said).toContain("go round in a loop");
		expect(said).toContain("in place of a link");
	});

	test("keeps a documentation folder's own link out of a look-alike", async () => {
		const p = await project({ "n�/a.md": "# look-alike\n" });
		mkdirSync(bytes(`${p.root}/n\xff`));
		writeFileSync(bytes(`${p.root}/n\xff/a.md`), "# target\n");
		p.link("docs", bytes("n\xff"));
		const docs = new DocsService({
			repoRoot: p.root,
			boardDir: join(p.root, "board"),
			stateDir: join(p.root, ".mfw"),
			taskKey: "T",
			log: silentLogger(),
			configured: async () => [{ id: "d", label: "Docs", path: "docs" }],
			save: async () => {},
		});
		await expect(docs.read("d", "a.md")).rejects.toThrow(/not valid Unicode/);
	});
});
