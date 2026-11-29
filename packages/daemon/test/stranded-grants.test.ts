/**
 * A secret grant that is for none of the attached projects. mfw never changes
 * which project a grant belongs to, or a path it names: the desk and `mfw
 * grants regrant` say which grant it is and the file to edit, propose no edit
 * that hands it to a project, and guess no reason. `regrant` writes only a path
 * into a grant that has none, after a typed yes and a last look.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
	cp,
	mkdir,
	readFile,
	rename,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { runAdoptCommand } from "../src/adopt-cli.ts";
import { boot } from "../src/boot.ts";
import { mutateConfig } from "../src/config.ts";
import { WorkloadSecretGrantStore } from "../src/credentials.ts";
import { readGrantFile } from "../src/grant-file.ts";
import { runGrantsCommand } from "../src/grants-cli.ts";
import { silentLogger } from "../src/log.ts";
import {
	projectBinding,
	projectRef,
	workloadSecretResolver,
} from "../src/project-binding.ts";
import { readProjectIdentity } from "../src/resources/identity.ts";
import type { Orchestrator, ProjectServices } from "../src/services.ts";
import { jsonLiteral } from "../src/stranded-grants.ts";
import { cleanDirs, repo, temp } from "./support/legacy-upgrade.ts";

const running: Orchestrator[] = [];
afterEach(async () => {
	for (const o of running.splice(0)) await o.shutdown().catch(() => {});
	await cleanDirs();
});

type Desk = { name: string; root: string };

async function serve(home: string, desks: Desk[]): Promise<Orchestrator> {
	const o = await boot({
		projects: desks,
		mfwHome: home,
		log: silentLogger(),
		autostart: false,
	});
	running.push(o);
	return o;
}

async function stop(o: Orchestrator): Promise<void> {
	await o.shutdown();
	running.splice(running.indexOf(o), 1);
}

const grantNotes = async (svc: ProjectServices) =>
	(await svc.inbox.list()).filter((i) =>
		i.id.startsWith("host_grant:secret_grants:"),
	);

type Notes = Awaited<ReturnType<typeof grantNotes>>;

/** Everything the notes put on a screen: their cards. */
const onCards = (notes: Notes): string =>
	notes
		.flatMap((n) => [
			n.card?.title ?? "",
			n.card?.why ?? "",
			...(n.card?.quotes ?? []).map((q) => q.text),
		])
		.join("\n");

/** The server attaches the desks, and stops: each one, with its grant notes. */
async function attach(home: string, desks: Desk[]) {
	const o = await serve(home, desks);
	const seen = [];
	for (const { name } of desks) {
		const svc = o.get(name);
		seen.push({
			name,
			projectId: svc.projectId,
			root: svc.root,
			notes: await grantNotes(svc),
		});
	}
	await stop(o);
	return seen;
}

const first = async (home: string, root: string, name = "demo") =>
	(await attach(home, [{ name, root }]))[0] as Awaited<
		ReturnType<typeof attach>
	>[number];

/**
 * The grants as written while the server runs, and each desk as it then reads.
 * A grant naming a project's id at another path stops that project attaching, so
 * such a one is only ever told by a desk that is already there.
 */
async function written(
	home: string,
	desks: Desk[],
	grants: (ids: string[]) => Record<string, unknown>,
) {
	const o = await serve(home, desks);
	await writeGrants(home, grants(desks.map((d) => o.get(d.name).projectId)));
	const seen = [];
	for (const { name } of desks) {
		const svc = o.get(name);
		seen.push({
			name,
			projectId: svc.projectId,
			root: svc.root,
			notes: await grantNotes(svc),
		});
	}
	await stop(o);
	return seen;
}

const grant = (id: string, more: Record<string, unknown>) => ({
	id,
	taskIds: null,
	environment: "OPENAI_API_KEY",
	source: { kind: "secret" as const, id },
	...more,
});

const grantFile = (home: string) => join(home, "workload-secret-grants.json");

/** As mfw writes it: one field to a line. */
const writeGrants = (home: string, grants: Record<string, unknown>) =>
	writeFile(
		grantFile(home),
		`${JSON.stringify({ version: 1, grants }, null, "\t")}\n`,
	);

const readGrants = async (home: string) =>
	JSON.parse(await readFile(grantFile(home), "utf8")).grants as Record<
		string,
		{ projectId: string; root?: string; environment: string }
	>;

function cli(home: string) {
	const out: string[] = [];
	const asked: string[] = [];
	const regrant = (
		answer: string | null = "yes",
		during?: () => Promise<void>,
	) => {
		out.length = 0;
		return runGrantsCommand(["regrant"], {
			home,
			env: {},
			out: (line) => out.push(line),
			err: (line) => out.push(line),
			ask: async (question) => {
				asked.push(question);
				await during?.();
				return answer;
			},
		});
	};
	return { out, asked, regrant, said: () => out.join("\n") };
}

/** A project the server attached, configured, with a grant of its own. */
async function granted(root?: string) {
	const home = await temp("mfw-sg-home-");
	const from = root ?? (await repo());
	const was = await first(home, from);
	const old = { projectId: was.projectId, root: was.root };
	await mutateConfig(home, (c) => {
		c.projects.push({ name: "demo", root: from });
	});
	await writeGrants(home, { openai: grant("openai", old) });
	return { home, old, ...cli(home) };
}

type Machine = Awaited<ReturnType<typeof granted>>;

const newPlace = async (prefix = "mfw-sg-to-") =>
	join(await temp(prefix), "repo");

async function adopt(home: string, to: string): Promise<string> {
	const said: string[] = [];
	const code = await runAdoptCommand([to], {
		home,
		env: {},
		out: (line) => said.push(line),
		err: (line) => said.push(line),
		ask: async () => "yes",
	});
	expect([code, said.join("\n")]).toEqual([0, expect.any(String)]);
	return said.join("\n");
}

const only = (home: string, desk: Desk) =>
	mutateConfig(home, (c) => {
		c.projects = [desk];
	});

/** The project is at another path, adopted and attached there. */
async function movedAndAttached(m: Machine) {
	const to = await newPlace();
	await rename(m.old.root, to);
	await adopt(m.home, to);
	return { to, desk: await first(m.home, to) };
}

/** Each way a grant comes to be for none of the attached projects. */
const WAYS: [
	string,
	(m: Machine) => Promise<{ desk: Awaited<ReturnType<typeof first>> }>,
][] = [
	["its project is adopted at another path", movedAndAttached],
	[
		"a copy is adopted while the project's folder cannot be read",
		async (m) => {
			const copy = await newPlace("mfw-sg-second-");
			await cp(m.old.root, copy, { recursive: true });
			await rename(m.old.root, `${m.old.root}.away`);
			await mkdir(m.old.root);
			await adopt(m.home, copy);
			return { desk: await first(m.home, copy) };
		},
	],
	[
		"its project is configured no more",
		async (m) => {
			const other = await repo();
			await only(m.home, { name: "demo", root: other });
			return { desk: await first(m.home, other) };
		},
	],
	[
		"it names another path than the project's",
		async (m) => {
			const [desk] = await written(
				m.home,
				[{ name: "demo", root: m.old.root }],
				([projectId]) => ({
					openai: grant("openai", { projectId, root: "/not/its/path" }),
				}),
			);
			return { desk: desk as NonNullable<typeof desk> };
		},
	],
	[
		"it names no path, and an id no project has",
		async (m) => {
			await writeGrants(m.home, {
				openai: grant("openai", { projectId: crypto.randomUUID() }),
			});
			return { desk: await first(m.home, m.old.root) };
		},
	],
];

/** What the grant names, as the file writes the two values. */
async function named(home: string) {
	const g = (await readGrants(home)).openai as {
		projectId: string;
		root?: string;
	};
	return {
		projectId: jsonLiteral(g.projectId),
		root: g.root === undefined ? null : jsonLiteral(g.root),
	};
}

const HEADING = "The projects the server has attached";

/** No message says why a grant is stranded: mfw cannot know. */
const REASONS =
	/\b(moved?|moves|moving|move-?d|disks?|restor\w*|snapshot\w*|renam\w*|unmount\w*|cop(?:y|ied|ies|ying))\b/i;
const withoutTheWarning = (said: string) =>
	said.replaceAll("never to a copy of it", "");

describe("a grant that is for none of the attached projects", () => {
	test.each(WAYS)(
		"is changed by nothing: %s",
		async (_name, strand) => {
			const m = await granted();
			await strand(m);
			const before = await readFile(grantFile(m.home), "utf8");

			await m.regrant("yes");

			expect(await readFile(grantFile(m.home), "utf8")).toBe(before);
			expect(m.asked).toEqual([]);
		},
		60_000,
	);

	test.each(WAYS)(
		"regrant says which it is, what stops and the file, and hands it to nobody: %s",
		async (_name, strand) => {
			const m = await granted();
			const { desk } = await strand(m);
			const is = await named(m.home);

			await m.regrant("yes");

			const said = m.said();
			expect(said).toContain('"openai"');
			expect(said).toContain("OPENAI_API_KEY");
			expect(said).toContain("fails to start");
			expect(said).toContain(`"projectId"  ${is.projectId}`);
			expect(said).toContain(`"root"       ${is.root ?? "none"}`);
			expect(said).toContain(jsonLiteral(grantFile(m.home)));
			expect(said).toContain("never to a copy of it");
			expect(withoutTheWarning(said)).not.toMatch(REASONS);
			// A project's two values stand only in the list of projects, never
			// beside the grant as what to give it.
			const [beforeList, list] = said.split(HEADING);
			expect(list).toContain(jsonLiteral(desk.root));
			expect(beforeList).not.toContain(jsonLiteral(desk.root));
		},
		60_000,
	);

	test.each(WAYS)(
		"the desk says the same, with no edit that gives it to this desk: %s",
		async (_name, strand) => {
			const m = await granted();
			const { desk } = await strand(m);
			const is = await named(m.home);

			expect(desk.notes).toHaveLength(1);
			const card = onCards(desk.notes);
			const sentence = desk.notes[0]?.card?.quotes[0];
			expect(sentence?.by).toBe("host");
			// mfw's own words come through as written: the file and the command.
			expect(sentence?.text).toContain("$MFW_HOME/workload-secret-grants.json");
			expect(sentence?.text).toContain("mfw grants regrant");
			expect(sentence?.text).toContain("fails to start");
			expect(sentence?.text).toContain("never to a copy of it");
			expect(sentence?.text).toContain("Take no value from this note");
			expect(card).toContain("openai");
			expect(card).toContain("OPENAI_API_KEY");
			expect(card).toContain(is.projectId);
			expect(card).toContain(is.root ?? "none");
			expect(card).not.toContain(desk.root);
			if (jsonLiteral(desk.projectId) !== is.projectId)
				expect(card).not.toContain(desk.projectId);
			expect(withoutTheWarning(card)).not.toMatch(REASONS);
		},
		60_000,
	);

	// The sentences hold for a project that is only not here now, too.
	test("is left to work again once its project is attached under the id and path it names", async () => {
		const m = await granted();
		const other = await repo();
		const away = `${m.old.root}.away`;
		await rename(m.old.root, away);
		await only(m.home, { name: "demo", root: other });
		const meanwhile = await first(m.home, other);
		expect(onCards(meanwhile.notes)).toContain(
			"If the project one names is only not attached now, change nothing.",
		);
		await m.regrant("yes");
		expect(m.said()).toContain("change nothing");

		await rename(away, m.old.root);
		await only(m.home, { name: "demo", root: m.old.root });

		const back = await first(m.home, m.old.root);
		expect(back.projectId).toBe(m.old.projectId);
		expect(back.notes).toEqual([]);
	}, 60_000);
});

/** A run of `binding` selects the grant: the secrets it is given, or the refusal. */
const startWith = (home: string, binding: Desk & { projectId: string }) =>
	workloadSecretResolver(
		WorkloadSecretGrantStore.at(home),
		{
			getVersioned: async () => ({ value: "never-real", version: "1" }),
			getSecretVersioned: async () => ({ value: "never-real", version: "1" }),
		} as never,
		projectBinding(binding.projectId, binding.root),
	)({
		projectId: projectRef(projectBinding(binding.projectId, binding.root)),
		taskId: null,
		grantIds: ["openai"],
	});

describe("the way out, followed to the letter", () => {
	test.each([
		["a grant naming an old path", false],
		["a grant naming no path at all", true],
	])(
		"works: %s",
		async (_name, rootless) => {
			const m = await granted();
			const { desk } = await movedAndAttached(m);
			if (rootless) {
				await writeGrants(m.home, {
					openai: grant("openai", { projectId: crypto.randomUUID() }),
				});
			}
			// As the notes say: until then, a run that selects it does not start.
			await expect(startWith(m.home, desk)).rejects.toThrow(
				"is not approved for this project",
			);
			await m.regrant("yes");
			// The owner picks this project from the list, and takes its two values.
			const lines = m.out.slice(m.out.findIndex((l) => l.startsWith(HEADING)));
			const at = lines.findIndex((l) => l.includes('"demo"'));
			const values = lines[at + 1]?.trim() as string;
			const picked = JSON.parse(`{${values}}`);
			expect(picked).toEqual({ projectId: desk.projectId, root: desk.root });
			const [projectId, root] = [
				values.slice(0, values.indexOf(', "root": ')),
				values.slice(values.indexOf('"root": ')),
			];
			const text = await readFile(grantFile(m.home), "utf8");
			const edited = rootless
				? text.replace(/"projectId": "[^"]*"/, `${projectId},\n\t\t\t${root}`)
				: text
						.replace(/"projectId": "[^"]*"/, projectId)
						.replace(/"root": "[^"]*"/, root);
			await writeFile(grantFile(m.home), edited);

			expect(readGrantFile(edited).problem).toBeNull();
			const given = await startWith(m.home, desk);
			expect(given.secretEnvironment.names()).toEqual(["OPENAI_API_KEY"]);
			await m.regrant("yes");
			expect(m.said()).not.toContain("fails to start");
			expect((await first(m.home, desk.root)).notes).toEqual([]);
		},
		60_000,
	);
});

describe("what regrant writes", () => {
	test("is only a path into a grant that has none: no project id and no path is ever changed", async () => {
		const m = await granted();
		const id = m.old.projectId;
		const grants = {
			pathless: grant("pathless", { projectId: id }),
			elsewhere: grant("elsewhere", { projectId: id, root: "/not/its/path" }),
			otherId: grant("otherId", {
				projectId: crypto.randomUUID(),
				root: m.old.root,
			}),
			nobody: grant("nobody", { projectId: crypto.randomUUID() }),
		};
		await writeGrants(m.home, grants);

		expect(await m.regrant("yes")).toBe(0);

		expect<unknown>(await readGrants(m.home)).toEqual({
			...grants,
			pathless: { ...grants.pathless, root: m.old.root },
		});
		expect(m.asked).toHaveLength(1);
	}, 60_000);

	/** A grant that names no path, which regrant can give one. */
	async function pathless() {
		const m = await granted();
		await writeGrants(m.home, {
			openai: grant("openai", { projectId: m.old.projectId }),
		});
		return m;
	}

	const changes: [string, (m: Machine) => Promise<void>][] = [
		[
			"the repository states another id",
			(m) =>
				writeFile(
					join(m.old.root, ".mfw", "state", "project.json"),
					JSON.stringify({ id: crypto.randomUUID(), createdAt: 1 }),
				),
		],
		[
			// The id stays known: only the path the owner was shown is no more.
			"the repository went elsewhere, with a link left where it was",
			async (m) => {
				const to = await newPlace();
				await rename(m.old.root, to);
				await symlink(to, m.old.root);
			},
		],
		[
			"the project is taken out of the configuration",
			(m) =>
				mutateConfig(m.home, (c) => {
					c.projects = [];
				}),
		],
		[
			"the grant now gives another secret",
			(m) =>
				writeGrants(m.home, {
					openai: {
						...grant("openai", { projectId: m.old.projectId }),
						environment: "SOMETHING_ELSE",
					},
				}),
		],
	];

	test.each(changes)(
		"nothing, when while the question waited %s",
		async (_name, change) => {
			const m = await pathless();
			let during = "";

			const code = await m.regrant("yes", async () => {
				await change(m);
				during = await readFile(grantFile(m.home), "utf8");
			});

			expect(m.asked).toHaveLength(1);
			expect(code).toBe(1);
			expect(await readFile(grantFile(m.home), "utf8")).toBe(during);
		},
		60_000,
	);

	test("nothing on any answer but yes, and the path after yes", async () => {
		const m = await pathless();
		const before = await readFile(grantFile(m.home), "utf8");
		for (const answer of ["", "y", "no", null])
			expect(await m.regrant(answer)).toBe(1);
		expect(await readFile(grantFile(m.home), "utf8")).toBe(before);

		expect(await m.regrant("yes")).toBe(0);

		expect((await readGrants(m.home)).openai?.root).toBe(m.old.root);
	}, 60_000);
});

describe("which desk is told", () => {
	test("the desk with the grant's id; every desk, where none has it", async () => {
		const home = await temp("mfw-sg-home-");
		const desks = [
			{ name: "one", root: await repo() },
			{ name: "two", root: await repo() },
		];
		const [a, b] = await written(home, desks, ([one]) => ({
			mine: grant("mine", { projectId: one, root: "/not/its/path" }),
			nobodys: grant("nobodys", { projectId: "gone", root: "/gone" }),
			pathless: grant("pathless", { projectId: one }),
		}));

		expect(onCards(a?.notes ?? [])).toContain("mine");
		expect(onCards(b?.notes ?? [])).not.toContain("mine");
		for (const desk of [a, b])
			expect(onCards(desk?.notes ?? [])).toContain("nobodys");
		// One that only lacks a path has its own note, with the command that adds it.
		const unplaced = (a?.notes ?? []).filter((n) =>
			n.detail.includes("no repository path"),
		);
		expect(unplaced).toHaveLength(1);
		expect(onCards(unplaced)).toContain("pathless");
		expect(onCards(b?.notes ?? [])).not.toContain("pathless");
	}, 60_000);
});

describe("hostile and long values", () => {
	const UNSAFE = ["\u001b", "\u0007", "‮", "​", "ㅤ"];
	/** An id a repository can state: control and invisible characters and quotes. */
	const HOSTILE = `x\u001b[2J\n  "root": "/home/me/real"‮​ㅤ”`;
	const clean = (said: string) => {
		for (const unsafe of UNSAFE) expect(said).not.toContain(unsafe);
	};

	const stateId = (root: string, id: string) =>
		writeFile(
			join(root, ".mfw", "state", "project.json"),
			JSON.stringify({ id, createdAt: 1 }),
		);

	// Words the desk's quote rules mark, in a path: nothing copied may carry one.
	test("come out of regrant byte for byte, escaped, a project's name too", async () => {
		const above = join(
			await temp("mfw-sg-claim-"),
			"we verified this",
			"tests passed and approved",
		);
		await mkdir(above, { recursive: true });
		const root = join(above, 'say "hi"  <new> `x` café');
		await rename(await repo(), root);
		const home = await temp("mfw-sg-home-");
		const name = "demo‮\u001b[2J";
		await first(home, root, name);
		await stateId(root, HOSTILE);
		const desk = await first(home, root, name);
		expect(desk.projectId).toBe(HOSTILE);
		await only(home, { name, root });
		await writeGrants(home, {
			openai: grant("openai", { projectId: "gone", root: `${root}/old` }),
		});
		const m = cli(home);

		await m.regrant("yes");

		clean(m.said());
		const lines = m.out.slice(m.out.findIndex((l) => l.startsWith(HEADING)));
		const fields = lines.find((l) => l.trim().startsWith('"projectId":'));
		expect(JSON.parse(`{${fields?.trim()}}`)).toEqual({
			projectId: HOSTILE,
			root: desk.root,
		});
		expect(m.said()).toContain(`"root"       ${jsonLiteral(`${root}/old`)}`);
		for (const line of m.out) expect(line).not.toContain("\n");
		// The desk's own words are untouched, and tell the owner to take no value
		// from a note: its marks can fall inside a name it shows.
		const told = await first(home, root, name);
		expect(told.notes).toHaveLength(1);
		const card = onCards(told.notes);
		clean(card);
		expect(card).toContain("(claimed, no host record)");
		expect(told.notes[0]?.card?.quotes[0]?.text).toContain(
			"Take no value from this note",
		);
		expect(told.notes[0]?.card?.quotes[0]?.text).not.toContain(
			"(claimed, no host record)",
		);
	}, 60_000);

	test("are shown on a card escaped and uncut", async () => {
		const m = await granted();
		const long = `/${"a".repeat(1500)}/the-end-of-the-path`;
		await writeGrants(m.home, {
			openai: grant("openai", {
				projectId: `${HOSTILE}${"b".repeat(400)}the-end-of-the-id`,
				root: `${long}‮\u0007`,
			}),
		});

		const desk = await first(m.home, m.old.root);

		const card = onCards(desk.notes);
		clean(card);
		expect(card).toContain("the-end-of-the-path");
		expect(card).toContain("the-end-of-the-id");
		expect(card).toContain(jsonLiteral(`${long}‮\u0007`));
		await m.regrant("yes");
		clean(m.said());
		expect(m.said()).toContain("the-end-of-the-id");
		expect(m.said()).toContain("the-end-of-the-path");
	}, 60_000);

	test("a value as the file writes it is the same string, in plain ASCII", () => {
		const hostile = `/a "b" \\ c\n\u001b\u007f‮”\u{e0041}é`;
		const literal = jsonLiteral(hostile);
		expect(literal).toMatch(/^[\x20-\x7e]+$/);
		expect(JSON.parse(literal)).toBe(hostile);
	});

	test("an id longer than any mfw writes is not an identity", async () => {
		const home = await temp("mfw-sg-home-");
		const root = await repo();
		await first(home, root);
		await stateId(root, "A".repeat(128));
		const read = () => readProjectIdentity(join(root, ".mfw"));
		expect((await read())?.id).toHaveLength(128);
		await stateId(root, "A".repeat(129));

		await expect(read()).rejects.toThrow(
			/project identity metadata is invalid/,
		);
		// And the server does not attach the project under it.
		const o = await serve(home, [{ name: "demo", root }]);
		expect(() => o.get("demo")).toThrow(/unknown project/);
		await rm(join(root, ".mfw"), { recursive: true, force: true });
	}, 60_000);
});
