/**
 * What a branch can cost the merge gate with links alone. The gate follows each
 * distinct target once, gives the rest of the server its turns, and past a
 * fixed number of links or targets follows no more: every changed file is then
 * held for the owner. Trees are written straight into throwaway repositories.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { removeTemps, temp } from "../../board-core/test/support/outside.ts";
import { repository } from "../../board-core/test/support/partial-clone.ts";
import { gitOk } from "../src/git.ts";
import {
	hostExecutedChange,
	MAX_LINK_TARGETS,
	MAX_LINKS_FOLLOWED,
} from "../src/merge-gate.ts";

setDefaultTimeout(120_000);
afterEach(removeTemps);

type Entry = [path: string, text: string, link?: "link"];

/** A commit of `entries` on top of a repository's first, and one changing `changed`. */
async function imported(entries: Entry[], changed: Entry[]) {
	const root = await repository(
		join(await temp("mfw-gate-scale-"), "project"),
		{
			"keep/first": "1\n",
		},
	);
	const data = (text: string) => `data ${Buffer.byteLength(text)}\n${text}\n`;
	const commit = (ref: string, from: string, of: Entry[]) =>
		`commit ${ref}\ncommitter t <t@t> 0 +0000\n${data("c")}from ${from}\n${of
			.map(
				([path, text, link]) =>
					`M ${link ? "120000" : "100644"} inline ${path}\n${data(text)}`,
			)
			.join("")}\n`;
	const head = await gitOk(["rev-parse", "HEAD"], root);
	const stream = `${commit("refs/heads/before", head, entries)}${commit("refs/heads/after", "refs/heads/before", changed)}`;
	const child = Bun.spawn(["git", "fast-import", "--quiet"], {
		cwd: root,
		stdin: Buffer.from(stream),
		stderr: "pipe",
	});
	if ((await child.exited) !== 0) {
		throw new Error(await new Response(child.stderr).text());
	}
	return {
		root,
		from: await gitOk(["rev-parse", "refs/heads/before"], root),
		to: await gitOk(["rev-parse", "refs/heads/after"], root),
	};
}

/** The gate's answer, and the longest the event loop waited for a turn. */
async function gated(r: Awaited<ReturnType<typeof imported>>) {
	const began = performance.now();
	let last = began;
	let gap = 0;
	let turns = 0;
	const beat = setInterval(() => {
		const now = performance.now();
		gap = Math.max(gap, now - last);
		last = now;
		turns++;
	}, 10);
	const change = await hostExecutedChange(r.root, r.from, r.to);
	clearInterval(beat);
	gap = Math.max(gap, performance.now() - last);
	return { change, gap, ms: performance.now() - began, turns };
}

const links = (
	count: number,
	at: (i: number) => string,
	to: (i: number) => string,
) => Array.from({ length: count }, (_, i): Entry => [at(i), to(i), "link"]);

const OTHER: Entry[] = [["src/unrelated.ts", "2\n"]];
const FILES: Entry[] = [
	["src/unrelated.ts", "1\n"],
	["target/x", "x\n"],
];
/** Far above what following each target once costs; it took 20 s before. */
const MOST_GAP = 4_000;

describe("many links", () => {
	test.each<[string, Entry[]]>([
		[
			"20,000 alike in a folder a protected link leads to",
			[
				[".github/workflows", "../wf", "link"],
				...links(
					20_000,
					(i) => `wf/l${i}`,
					() => "../target",
				),
			],
		],
		[
			"20,000 alike under a protected folder",
			links(
				20_000,
				(i) => `.github/workflows/l${i}`,
				() => "../../target",
			),
		],
		[
			"20,000 that differ",
			links(
				20_000,
				(i) => `.github/workflows/l${i}`,
				(i) => `../../target/${i}`,
			),
		],
	])("past the number followed hold every file: %s", async (name, entries) => {
		const said = await gated(await imported([...FILES, ...entries], OTHER));
		console.log(
			name,
			Math.round(said.ms),
			"ms, longest wait",
			Math.round(said.gap),
		);
		expect(said.change?.tooManyLinks).toBe(true);
		expect(said.change?.paths).toEqual(["src/unrelated.ts"]);
		expect(said.gap).toBeLessThan(MOST_GAP);
	});

	test("more distinct targets than are read hold every file", async () => {
		const r = await imported(
			[
				...FILES,
				...links(
					MAX_LINK_TARGETS + 1,
					(i) => `.claude/skills/s${i}`,
					(i) => `../../skills/s${i}`,
				),
			],
			OTHER,
		);
		const said = await gated(r);
		console.log(
			"targets",
			Math.round(said.ms),
			"ms, longest wait",
			Math.round(said.gap),
		);
		expect(said.change?.tooManyLinks).toBe(true);
		expect(said.turns).toBeGreaterThan(5);
	});

	test("up to the numbers followed are all followed", async () => {
		const r = await imported(
			[
				...FILES,
				...links(
					MAX_LINKS_FOLLOWED - 10,
					(i) => `.github/workflows/l${i}`,
					() => "../../target",
				),
			],
			[["target/x", "y\n"], ...OTHER],
		);
		const said = await gated(r);
		console.log(
			"under",
			Math.round(said.ms),
			"ms, longest wait",
			Math.round(said.gap),
		);
		expect(said.change?.tooManyLinks).toBeUndefined();
		expect(said.change?.paths).toEqual(["target/x"]);
		expect(said.gap).toBeLessThan(MOST_GAP);
	});

	test("one alike is followed once, however many there are", async () => {
		const r = await imported(
			[
				...FILES,
				...links(
					4_000,
					(i) => `.github/workflows/l${i}`,
					() => "../../target",
				),
				// Past the cap on targets if each link counted as one.
			],
			[["target/x", "y\n"]],
		);
		expect(MAX_LINK_TARGETS).toBeLessThan(4_000);
		expect((await gated(r)).change?.paths).toEqual(["target/x"]);
	});

	test("links below a folder reached by way of folders within folders are found", async () => {
		const r = await imported(
			[
				...FILES,
				[".github/workflows", "../a", "link"],
				["a/b/c/d", "../../../e", "link"],
				["e/f", "../target", "link"],
				["ab/g", "../loose", "link"],
				["loose/x", "x\n"],
			],
			[
				["target/x", "y\n"],
				["loose/x", "y\n"],
			],
		);
		expect((await gated(r)).change?.paths).toEqual(["target/x"]);
	});

	test("an ordinary large workspace is nowhere near either number", async () => {
		// As a pnpm workspace commits it when it commits its links: every package
		// linked into every other's modules, and its instructions shared.
		const packages = 600;
		const r = await imported(
			[
				...FILES,
				["AGENTS.md", "a\n"],
				...links(
					packages,
					(i) => `packages/p${i}/AGENTS.md`,
					() => "../../AGENTS.md",
				),
				...links(
					packages * 20,
					(i) =>
						`packages/p${i % packages}/node_modules/d${Math.floor(i / packages)}`,
					(i) => `../../p${(i * 7) % packages}`,
				),
				...links(
					packages,
					(i) => `node_modules/p${i}`,
					(i) => `../packages/p${i}`,
				),
			],
			OTHER,
		);
		const said = await gated(r);
		console.log(
			"workspace",
			Math.round(said.ms),
			"ms, longest wait",
			Math.round(said.gap),
		);
		expect(said.change).toBeNull();
	});

	test("exact cap boundaries: at MAX_LINKS_FOLLOWED stays within cap, +1 trips it", async () => {
		const at = await imported(
			[
				...FILES,
				...links(
					MAX_LINKS_FOLLOWED,
					(i) => `.github/workflows/l${i}`,
					() => "../../target",
				),
			],
			[["target/x", "y\n"], ...OTHER],
		);
		const atSaid = await gated(at);
		expect(atSaid.change?.tooManyLinks).toBeUndefined();
		expect(atSaid.change?.paths).toEqual(["target/x"]);

		const over = await imported(
			[
				...FILES,
				...links(
					MAX_LINKS_FOLLOWED + 1,
					(i) => `.github/workflows/l${i}`,
					() => "../../target",
				),
			],
			OTHER,
		);
		const overSaid = await gated(over);
		expect(overSaid.change?.tooManyLinks).toBe(true);
		expect(overSaid.change?.paths).toEqual(["src/unrelated.ts"]);
	});

	test("many links in distinct folders into a shared deep folder stay fast and non-blocking", async () => {
		const deep = Array(1_500).fill("d").join("/");
		const r = await imported(
			[
				...FILES,
				[`${deep}/k`, "k\n"],
				...links(
					MAX_LINKS_FOLLOWED,
					(i) => `.github/workflows/f${i}/l`,
					() => `../../../${deep}/t`,
				),
			],
			OTHER,
		);
		const said = await gated(r);
		console.log(
			"deep-same",
			Math.round(said.ms),
			"ms, longest wait",
			Math.round(said.gap),
		);
		expect(said.change).toBeNull();
		expect(said.ms).toBeLessThan(10_000);
		expect(said.gap).toBeLessThan(500);
	});
});
