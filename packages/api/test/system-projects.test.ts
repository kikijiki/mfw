import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Orchestrator, ProjectServices } from "@mfw/daemon/services";
import { createCaller } from "../src/root.ts";

const scratch: string[] = [];

afterEach(async () => {
	for (const path of scratch.splice(0)) {
		await rm(path, { recursive: true, force: true });
	}
});

/** Names as people type them, each with a character that on its own can't be seen. */
const REAL_SEQUENCES = [
	// family and professions: zero-width joiners between emoji
	"\u{1F468}\u200d\u{1F469}\u200d\u{1F467}\u200d\u{1F466}",
	"\u{1F469}\u200d\u{1F4BB}",
	"\u{1F468}\u{1F3FD}\u200d⚕\ufe0f",
	"\u{1F3F3}\ufe0f\u200d\u{1F308}",
	"❤\ufe0f\u200d\u{1F525}",
	// red heart, warning, gear
	"❤\ufe0f",
	"⚠\ufe0f ops",
	"⚙\ufe0f config",
	// keycaps
	"1\ufe0f\u20e3 first",
	"#\ufe0f\u20e3",
	"*\ufe0f\u20e3",
	// the three subdivision flags
	"\u{1F3F4}\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}\u{e007f}",
	"\u{1F3F4}\u{e0067}\u{e0062}\u{e0073}\u{e0063}\u{e0074}\u{e007f}",
	"\u{1F3F4}\u{e0067}\u{e0062}\u{e0077}\u{e006c}\u{e0073}\u{e007f}",
	// flags and a skin tone
	"\u{1F1EE}\u{1F1F9} \u{1F44D}\u{1F3FE}",
	// Persian, and Devanagari after a virama
	"می\u200cخواهم",
	"क्\u200cष",
];

function caller(
	projects: Array<Pick<ProjectServices, "name" | "root">> = [],
	attach?: Orchestrator["attach"],
	detach?: Orchestrator["detach"],
) {
	const orchestrator = {
		list: () => projects,
		attach,
		detach,
	} as unknown as Orchestrator;
	return createCaller({ orchestrator });
}

describe("the project repository picker", () => {
	test("lists folders, identifies Git roots, and marks attached repositories", async () => {
		const root = await mkdtemp(join(tmpdir(), "mfw-picker-"));
		scratch.push(root);
		const repo = join(root, "alpha");
		await mkdir(join(repo, ".git"), { recursive: true });
		await mkdir(join(root, "zeta"));
		await writeFile(join(root, "not-a-folder"), "ignored");

		const result = await caller([
			{ name: "alpha", root: repo },
		]).system.projectDirectory({
			path: root,
		});

		expect(result.path).toBe(root);
		expect(result.parent).toBeTruthy();
		expect(result.directories.map((entry) => entry.name)).toEqual([
			"alpha",
			"zeta",
		]);
		expect(result.directories[0]).toMatchObject({
			path: repo,
			isRepository: true,
			attached: true,
		});
		expect(result.directories[1]).toMatchObject({
			isRepository: false,
			attached: false,
		});
	});

	test("derives a unique project name from the selected repository", async () => {
		const root = await mkdtemp(join(tmpdir(), "mfw-project-"));
		scratch.push(root);
		const selected = join(root, "demo");
		await mkdir(selected);
		let attachedName = "";

		const api = caller(
			[{ name: "demo", root: join(root, "elsewhere") }],
			async (config) => {
				attachedName = config.name;
				return {
					name: config.name,
					root: config.root,
					integrationBranch: "main",
				} as ProjectServices;
			},
		);

		const result = await api.system.addProject({ root: selected });

		expect(attachedName).toBe("demo-2");
		expect(result.name).toBe("demo-2");
	});

	test("passes the board template and board folder to attach, and can create the folder", async () => {
		const root = await mkdtemp(join(tmpdir(), "mfw-project-"));
		scratch.push(root);
		const repo = join(root, "demo");
		await mkdir(repo);
		const boards = join(root, "boards");
		await mkdir(boards);
		const boardRoot = join(boards, "demo-board");
		let seen: Record<string, unknown> = {};
		const api = caller([], async (config) => {
			seen = { ...config };
			return {
				name: config.name,
				root: config.root,
				integrationBranch: "main",
			} as ProjectServices;
		});

		await api.system.addProject({
			root: repo,
			boardRoot,
			template: "kanban",
			createBoardFolder: true,
		});

		expect(seen.template).toBe("kanban");
		expect(seen.boardRoot).toBe(boardRoot);
		expect(seen).not.toHaveProperty("createBoardFolder");
		expect((await stat(boardRoot)).isDirectory()).toBe(true);

		await expect(
			api.system.addProject({
				root: repo,
				boardRoot: join(root, "no-parent", "board"),
				createBoardFolder: true,
			}),
		).rejects.toThrow("cannot create");
	});

	describe("a desk's name is checked when it is attached", () => {
		const attached = (names: string[] = []) => {
			const seen: string[] = [];
			const api = caller(
				names.map((name) => ({ name, root: "/repo/other" })),
				async (config) => {
					seen.push(config.name);
					return {
						name: config.name,
						root: config.root,
						integrationBranch: "main",
					} as ProjectServices;
				},
			);
			return { api, seen };
		};
		/** The refusal: a 400 in plain words, and nothing attached. */
		const refused = async (name: string, words: RegExp) => {
			const { api, seen } = attached();
			const error = await api.system
				.addProject({ name, root: "/repo/demo" })
				.then(
					() => null,
					(e: unknown) => e as { code?: string; message: string },
				);
			expect(error?.code).toBe("BAD_REQUEST");
			expect(error?.message).toMatch(words);
			// plain words: no schema dump, no regular expression, no echo of the name
			expect(error?.message).not.toMatch(/[[{\\]|zod|regex/i);
			expect(seen).toEqual([]);
		};

		test("81 characters are refused; 80 are fine, counted as characters, not UTF-16 units", async () => {
			await refused("a".repeat(81), /at most 80 characters/);
			await refused("\u{1F600}".repeat(81), /at most 80 characters/);
			for (const name of ["a".repeat(80), "\u{1F600}".repeat(80)]) {
				const { api } = attached();
				expect((await api.system.addProject({ name, root: "/r/x" })).name).toBe(
					name,
				);
			}
		});

		test("empty, blank and dot-only names are refused with one sentence", async () => {
			for (const name of [
				"",
				"   ",
				"\t\n",
				"\u00a0",
				".",
				"..",
				"...",
				" .. ",
				"\u00a0.\u00a0",
				// full-width dots, and the two-dot leader: dots once normalised
				"．．",
				"‥",
			])
				await refused(name, /^A project’s name can’t be empty or only dots\.$/);
		});

		test("emoji sequences and the joiners that scripts are written with stand, whole", async () => {
			for (const name of REAL_SEQUENCES) {
				const { api } = attached();
				expect((await api.system.addProject({ name, root: "/r/x" })).name).toBe(
					name,
				);
			}
		});

		test("a name from the folder keeps its emoji sequences too", async () => {
			for (const folder of REAL_SEQUENCES) {
				const { api } = attached();
				const result = await api.system.addProject({ root: `/repo/${folder}` });
				expect(result.name).toBe(folder);
			}
		});

		test("a joiner or selector doing nothing visible is still refused", async () => {
			for (const bad of [
				// a zero-width joiner with an emoji on one side only, or doubled
				"\u{1F468}\u200d",
				"\u200d\u{1F468}",
				"a\u200d\u{1F468}",
				"\u{1F468}\u200da",
				"\u{1F468}\u200d\u200d\u{1F469}",
				// the emoji selector after a letter or a digit that is no keycap
				"a\ufe0f",
				"1\ufe0f",
				"❤\ufe0f\ufe0f",
				"❤\ufe0e",
				// the non-joiner between Latin letters, beside a space, or across scripts
				"ver\u200cified",
				"می\u200c",
				"\u200cم",
				"م\u200ca",
				"م\u200cक",
				// tags: text nobody sees, an unfinished flag, a region with no flag
				"a\u{e0067}\u{e007f}",
				"\u{1F3F4}\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}",
				"\u{1F3F4}\u{e0075}\u{e0073}\u{e0074}\u{e0078}\u{e007f}",
				// text-direction characters, beside an emoji or not
				"\u{1F468}\u202e\u200d\u{1F469}",
				"❤\u200f",
			])
				await refused(bad, /characters that can’t be seen/);
		});

		test("control, bidi and invisible characters are refused", async () => {
			for (const bad of [
				"a\u0000b",
				"a\nb",
				"a\tb",
				"a\u001bb",
				"a\u007fb",
				"a\u0085b",
				"a‮b",
				"a⁦b",
				"a‎b",
				"a​b",
				"a‍b",
				"a b",
				"a­b",
				"aㅤb",
				"a\u{e0041}b",
				"a\ud800b",
				"ab",
			])
				await refused(bad, /characters that can’t be seen/);
		});

		test("the name is trimmed, and ordinary names in any script stand", async () => {
			for (const [name, want] of [
				["  harbor  ", "harbor"],
				["Café ordres", "Café ordres"],
				["港の机", "港の机"],
				['a"b <c> {d}', 'a"b <c> {d}'],
			] as const) {
				const { api } = attached();
				expect((await api.system.addProject({ name, root: "/r/x" })).name).toBe(
					want,
				);
			}
		});

		test("a name taken from the folder is made to fit, since the owner typed none to correct", async () => {
			for (const [folder, want] of [
				["b".repeat(200), "b".repeat(80)],
				["\u{1F600}".repeat(81), "\u{1F600}".repeat(80)],
				["har‮bor​", "harbor"],
				["​‮", "project"],
			] as const) {
				const { api } = attached();
				const result = await api.system.addProject({ root: `/repo/${folder}` });
				expect(result.name).toBe(want);
			}
		});

		test("a second desk of an 80-character name is numbered and still fits", async () => {
			const long = "c".repeat(80);
			const { api } = attached([long]);
			const result = await api.system.addProject({ name: long, root: "/r/x" });
			expect(result.name).toBe(`${"c".repeat(78)}-2`);
		});
	});

	test("removes an attachment without exposing a data-deletion option", async () => {
		let detached = "";
		const api = caller([], undefined, async (name) => {
			detached = name;
			return { name, root: "/repo/demo", configRemoved: true };
		});

		const result = await api.system.removeProject({ name: "demo" });

		expect(detached).toBe("demo");
		expect(result).toEqual({
			name: "demo",
			root: "/repo/demo",
			configRemoved: true,
		});
		const staleClientResult = await api.system.removeProject({
			name: "demo",
			deleteMfwData: true,
		} as { name: string });
		expect(staleClientResult.configRemoved).toBe(true);
		expect(detached).toBe("demo");
	});
});
