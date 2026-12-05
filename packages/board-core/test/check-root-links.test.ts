/**
 * A check root that board.yaml names is followed as the programs that read it
 * follow it. Where that depends on who follows, or a name is no text, the
 * checks say so and read nothing. A `coverage` rule is used: it reads its
 * tables without asking git about the folder. Throwaway folders only.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { collectIssues } from "../src/checks.ts";
import { parseBoardConfig } from "../src/config.ts";
import type { BoardStore } from "../src/store.ts";
import { put, removeTemps, temp } from "./support/outside.ts";
import { repository } from "./support/partial-clone.ts";

const home = process.cwd();
afterEach(async () => {
	process.chdir(home);
	await removeTemps();
});

const bytes = (path: string) => Buffer.from(path, "latin1");

/** A table with one open row, which the checks report by its id. */
const table = (id: string) => ({ "t.tsv": `id\tstate\n${id}\topen\n` });

async function laid(files: Record<string, string> = {}) {
	const base = await temp("mfw-roots-");
	const project = await repository(join(base, "project"), {
		"board/keep": "k\n",
		...files,
	});
	return { base, project, board: join(project, "board") };
}

const under = (folder: string, files: Record<string, string>) =>
	Object.fromEntries(
		Object.entries(files).map(([name, text]) => [`${folder}/${name}`, text]),
	);

const config = (root: string) =>
	parseBoardConfig({
		mfw: 1,
		types: {
			task: {
				dir: "tasks",
				layout: "flat",
				id: { strategy: "own-sequence", key: "TK" },
				fields: { closes: { type: "string", list: true } },
			},
		},
		roots: { code: root },
		coverage: [
			{
				id: "c",
				root: "code",
				source: "t.tsv",
				id_column: "id",
				open_when: { column: "state", equals: "open" },
				closed_by: { type: "task", field: "closes" },
				severity: "error",
			},
		],
	});

/** The open rows the rule found, by id. */
async function read(
	board: string,
	root: string,
	opts: Record<string, unknown> = {},
) {
	const store = { validate: async () => [] } as unknown as BoardStore;
	const issues = await collectIssues(store, config(root), board, {
		docs: [],
		rules: new Set(["c"]),
		env: {},
		...opts,
	});
	return issues
		.filter((i) => i.rule === "c")
		.map(
			(i) =>
				/ROW|REAL|LOOKALIKE|OWN|OTHER|AWAY/.exec(i.message)?.[0] ?? i.message,
		);
}

const refusal = (board: string, root: string) =>
	read(board, root).then(
		(found) => `read: ${found.join(", ")}`,
		(e) => (e as Error).message,
	);

describe("a check root of board.yaml", () => {
	test("through /proc is refused, whatever folder the checks run from", async () => {
		const p = await laid(under("sub", table("ROW")));
		symlinkSync("/proc/self/cwd", join(p.project, "here"));
		process.chdir(join(p.project, "sub"));
		const said = await refusal(p.board, "../here");
		expect(said).toContain("/proc or /dev/fd");
		expect(said).toContain("check root");
		expect(said).toContain("--root");
	});

	test("with a link to a name that is no text reads no look-alike", async () => {
		const p = await laid(under("n�", table("LOOKALIKE")));
		mkdirSync(bytes(`${p.project}/n\xff`));
		writeFileSync(bytes(`${p.project}/n\xff/t.tsv`), table("REAL")["t.tsv"]);
		symlinkSync(bytes("n\xff"), join(p.project, "code"));
		expect(await refusal(p.board, "../code")).toContain("not valid Unicode");
	});

	test("with a backslash is not read as another folder", async () => {
		const p = await laid({
			...under("a\\b", table("OWN")),
			...under("a/b", table("OTHER")),
		});
		expect(await refusal(p.board, "../a\\b")).toContain("backslash");
	});

	test.each([
		["goes round in a loop", "../round", /loop/],
		["cannot be looked at", "../shut/in", /EACCES/],
	])("that %s is not taken for a folder that is not there", async (_n, root, said) => {
		const p = await laid(under("shut/in", table("ROW")));
		symlinkSync("round", join(p.project, "round"));
		chmodSync(join(p.project, "shut"), 0);
		try {
			const refused = await refusal(p.board, root);
			expect(refused).toMatch(said);
			expect(refused).toContain("--root");
		} finally {
			chmodSync(join(p.project, "shut"), 0o755);
		}
	});

	test("can still be given for one run, or recorded", async () => {
		const p = await laid(under("src", table("ROW")));
		symlinkSync("/proc/self/cwd", join(p.project, "here"));
		const src = join(p.project, "src");
		expect(
			await read(p.board, "../here", { rootOverrides: { code: src } }),
		).toEqual(["ROW"]);
		const owner = {
			recorded: () => ({ path: src, declared: "../here" }),
			recordedForAnother: () => undefined,
			envNamesBoard: false,
			recordCommand: () => "record",
		};
		expect(await read(p.board, "../here", { owner })).toEqual(["ROW"]);
	});

	test("that is an ordinary link stays read", async () => {
		const p = await laid(under("src", table("ROW")));
		symlinkSync("src", join(p.project, "code"));
		expect(await read(p.board, "../code")).toEqual(["ROW"]);
		await put(p.base, under("else", table("AWAY")));
		symlinkSync("../else", join(p.project, "away"));
		expect(await refusal(p.board, "../away")).toContain(
			"outside the board's repository",
		);
		expect(await refusal(p.board, "../none")).toContain("cannot read");
	});
});
