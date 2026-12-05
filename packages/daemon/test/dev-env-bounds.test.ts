/**
 * An environment file may be a megabyte of anything a commit holds. Reading
 * what it names costs time and memory in proportion to its length: each word is
 * taken apart one folder at a time, and one no system call could be given not
 * at all. Measured in a process of its own, over a throwaway repository.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { removeTemps, temp } from "../../board-core/test/support/outside.ts";
import { repository } from "../../board-core/test/support/partial-clone.ts";
import { MAX_ENV_FILE_BYTES } from "../src/containment/dev-env-sources.ts";
import { gitOk } from "../src/git.ts";

setDefaultTimeout(180_000);
afterEach(removeTemps);

const MEASURE = join(import.meta.dir, "support", "env-words-measure.ts");
/** Far above what a linear reading needs, far below what taking every prefix does. */
const MOST_MS = 30_000;
const MOST_MB = 600;
const FILL = MAX_ENV_FILE_BYTES - 64;

/** `start`, then `unit` as often as fits in one environment file. */
const filled = (start: string, unit: string, end = "x\n") =>
	`${start}${unit.repeat(Math.floor((FILL - start.length) / unit.length))}${end}`;

function many(unit: (i: number) => string): string {
	const words: string[] = [];
	for (let i = 0, size = 0; size < FILL; i++) {
		const word = unit(i);
		size += word.length + 1;
		if (size < FILL) words.push(word);
	}
	return `${words.join(" ")}\n`;
}

async function measured(
	envrc: string,
	links: Record<string, string>,
	files: Record<string, string> = {},
	asked: number[] = [],
) {
	const base = await temp("mfw-env-bounds-");
	const root = await repository(join(base, "project"), {
		".envrc": envrc,
		"tools/x": "x\n",
		...files,
	});
	for (const [name, target] of Object.entries(links)) {
		mkdirSync(dirname(join(root, name)), { recursive: true });
		symlinkSync(target, join(root, name));
	}
	await gitOk(["add", "-A"], root);
	await gitOk(["commit", "-qm", "more", "--allow-empty"], root);
	const commit = await gitOk(["rev-parse", "HEAD"], root);
	const child = Bun.spawn(
		[process.execPath, MEASURE, root, commit, ...asked.map(String)],
		{ stdout: "pipe", stderr: "pipe", timeout: 120_000 },
	);
	const out = await new Response(child.stdout).text();
	const code = await child.exited;
	if (code !== 0) {
		throw new Error(`exit ${code}: ${await new Response(child.stderr).text()}`);
	}
	return JSON.parse(out) as {
		ms: number;
		gap: number;
		peakMb: number;
		longest: number;
	};
}

describe("a megabyte of environment file", () => {
	test.each<[string, string, Record<string, string>]>([
		[
			"one word through a link that goes round",
			filled("source l/", "a/"),
			{ l: "l" },
		],
		["one word with no link", filled("source l/", "a/"), { other: "tools" }],
		["one word through a link", filled("source lib/", "a/"), { lib: "tools" }],
		["a word of slashes", filled("source ", "/"), { lib: "tools" }],
		["a word of steps up", filled("source ", "../"), { lib: "tools" }],
		[
			"many words through a link that goes round",
			many((i) => `l/${i}`),
			{ l: "l" },
		],
		[
			"the longest words a system call takes",
			many(() => `lib/${"a/".repeat(2000)}x${Math.random()}`),
			{ lib: "tools" },
		],
		["one long name", filled("source lib/", "a"), { lib: "tools" }],
		[
			"the longest words through a link that goes round",
			many((i) => `l/${"a/".repeat(2000)}${i}`),
			{ l: "l" },
		],
	])("is read within bounds: %s", async (name, envrc, links) => {
		expect(envrc.length).toBeGreaterThan(FILL - 5000);
		const cost = await measured(envrc, links);
		console.log(name, JSON.stringify(cost));
		expect(cost.ms).toBeLessThan(MOST_MS);
		expect(cost.peakMb).toBeLessThan(MOST_MB);
		// What is said of it is bounded too.
		expect(cost.longest).toBeLessThan(100_000);
		// The rest of the process keeps getting turns.
		expect(cost.gap).toBeLessThan(5_000);
	});

	test("and watched paths as long as an evaluation may report", async () => {
		const cost = await measured(
			"use flake\n",
			{ lib: "tools" },
			{},
			Array.from({ length: 200 }, (_, i) => (i < 4 ? 400_000 : 2000 - i)),
		);
		console.log("watched", JSON.stringify(cost));
		expect(cost.ms).toBeLessThan(MOST_MS);
		expect(cost.peakMb).toBeLessThan(MOST_MB);
	});

	test("many short words through a committed link into a deep folder stay fast and non-blocking", async () => {
		const base = await temp("mfw-env-deep-");
		const root = await repository(join(base, "project"), { "keep/a": "a\n" });
		const deep = Array(1_500).fill("d").join("/");
		const words = Array.from(
			{ length: 2_500 },
			(_, i) => `L/${i.toString(36)}`,
		);
		const envrc = `# ${words.join(" ")}\n`;
		const data = (s: string) => `data ${Buffer.byteLength(s)}\n${s}\n`;
		const head = await gitOk(["rev-parse", "HEAD"], root);
		const stream =
			`commit refs/heads/deep\ncommitter t <t@t> 1 +0000\n${data("d")}from ${head}\n` +
			`M 100644 inline .envrc\n${data(envrc)}` +
			`M 100644 inline ${deep}/k\n${data("k\n")}` +
			`M 120000 inline L\ndata ${deep.length}\n${deep}\n`;
		const imp = Bun.spawn(["git", "fast-import", "--quiet", "--force"], {
			cwd: root,
			stdin: Buffer.from(stream),
			stderr: "pipe",
		});
		if ((await imp.exited) !== 0) {
			throw new Error(await new Response(imp.stderr).text());
		}
		const commit = await gitOk(["rev-parse", "refs/heads/deep"], root);
		const child = Bun.spawn([process.execPath, MEASURE, root, commit], {
			stdout: "pipe",
			stderr: "pipe",
			timeout: 60_000,
		});
		const out = await new Response(child.stdout).text();
		const code = await child.exited;
		if (code !== 0) {
			throw new Error(
				`exit ${code}: ${await new Response(child.stderr).text()}`,
			);
		}
		const cost = JSON.parse(out) as {
			ms: number;
			gap: number;
			peakMb: number;
			longest: number;
		};
		console.log("deep-words", JSON.stringify(cost));
		expect(cost.ms).toBeLessThan(2_000);
		expect(cost.gap).toBeLessThan(200);
		expect(cost.peakMb).toBeLessThan(MOST_MB);
	});
});
