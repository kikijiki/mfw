/**
 * The two walks of a git directory for links that lead out of it: the one before
 * every git command, and the one through the large-file and annex stores. Names
 * are made as bytes where a string cannot hold them. The only thing outside is a
 * canary in a throwaway folder.
 */
import { heapStats } from "bun:jsc";
import { afterEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	mkdirSync,
	readdirSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { errorText } from "../src/refusal-text.ts";
import {
	STORE_LIMITS,
	storeRefusal,
	unlisted,
} from "../src/repository-links.ts";
import { borrowedPart } from "../src/repository-pointer.ts";
import { removeTemps, temp } from "./support/outside.ts";

const locked: string[] = [];
afterEach(async () => {
	for (const dir of locked.splice(0)) chmodSync(dir, 0o700);
	await removeTemps();
});

/** `parts` below `root`, each a string or the bytes of a name. */
const at = (root: string, ...parts: (string | Buffer)[]): Buffer =>
	Buffer.concat([
		Buffer.from(root),
		...parts.flatMap((p) => [Buffer.from("/"), Buffer.from(p)]),
	]);

/** A name of bytes that are not UTF-8, as a Latin-1 tool writes "café". */
const LATIN1 = Buffer.from("caf\xe9", "latin1");

/** Every way bytes can fail to be UTF-8. */
const NOT_UTF8: readonly number[][] = [
	[0xff],
	[0x80],
	[0xc0, 0xaf],
	[0xc1, 0xbf],
	[0xe2, 0x82],
	[0xe0, 0x80, 0x80],
	[0xed, 0xa0, 0x80],
	[0xed, 0xa0, 0xbd, 0xed, 0xb8, 0x80],
	[0xf0, 0x90, 0x80],
	[0xf4, 0x90, 0x80, 0x80],
	[0xf8, 0x88, 0x80, 0x80, 0x80],
	[0xfe, 0xff],
];

/** A git directory's shape, and a folder outside it that holds a canary. */
async function gitDir(): Promise<{ git: string; outside: string }> {
	const base = await temp("mfw-links-");
	const git = join(base, "repo.git");
	for (const part of ["objects", "refs", "logs"]) {
		mkdirSync(join(git, part), { recursive: true });
	}
	const outside = join(base, "outside");
	mkdirSync(outside);
	writeFileSync(join(outside, "CANARY"), "canary\n");
	return { git, outside };
}

const perCommand = (git: string) => borrowedPart(git, git);
const stores = (git: string) => storeRefusal(git, git);

const WALKS = [
	{ name: "before a command", top: "logs", walk: perCommand },
	{ name: "through the stores", top: "lfs", walk: stores },
] as const;

for (const { name, top, walk } of WALKS) {
	describe(`the walk ${name}`, () => {
		test("sees a link below a folder whose name is not UTF-8, whatever the bytes", async () => {
			const missed: string[] = [];
			for (const bytes of NOT_UTF8) {
				const { git, outside } = await gitDir();
				const folder = Buffer.from([0x6e, ...bytes, 0x7a]);
				mkdirSync(at(git, top, folder), { recursive: true });
				symlinkSync(outside, at(git, top, folder, "out"));
				const refusal = await walk(git);
				if (refusal?.reason !== "git-odd-path") {
					missed.push(`${folder.toString("hex")}: ${refusal?.reason}`);
				}
			}
			expect(missed).toEqual([]);
		});

		test("names a link it cannot read safely, and says to rename it", async () => {
			const { git, outside } = await gitDir();
			mkdirSync(join(git, top), { recursive: true });
			symlinkSync(outside, at(git, top, LATIN1));
			const refusal = await walk(git);
			expect(refusal?.reason).toBe("git-odd-path");
			expect(refusal?.facts.link).toBe(`${join(git, top)}/caf%E9`);
			expect(refusal?.facts.target).toBe(outside);
			expect(refusal?.message).toContain("rename");
			expect(errorText(refusal)).not.toContain("\ufffd");
		});

		test("is not led past such a folder by one named as its string reading", async () => {
			const { git, outside } = await gitDir();
			mkdirSync(at(git, top, "caf\ufffd"), { recursive: true });
			mkdirSync(at(git, top, LATIN1));
			symlinkSync(outside, at(git, top, LATIN1, "out"));
			expect((await walk(git))?.reason).toBe("git-odd-path");
		});

		// A looser reading of any of these names something inside; the link is
		// followed by git to what its own bytes name.
		const ODD_LINKS: readonly {
			name: string;
			plant: (git: string, top: string, outside: string) => void;
		}[] = [
			{
				name: "a link named a\\b beside a folder a/b",
				plant: (git, top, outside) => {
					mkdirSync(join(git, top, "a", "b"), { recursive: true });
					symlinkSync(outside, join(git, top, "a\\b"));
				},
			},
			{
				name: "a link in a folder x\\y beside a folder x/y",
				plant: (git, top, outside) => {
					mkdirSync(join(git, top, "x\\y"), { recursive: true });
					mkdirSync(join(git, top, "x", "y", "ln"), { recursive: true });
					symlinkSync(outside, join(git, top, "x\\y", "ln"));
				},
			},
			{
				name: "a link to a\\b, itself a link out, beside a folder a/b",
				plant: (git, top, outside) => {
					mkdirSync(join(git, top), { recursive: true });
					mkdirSync(join(git, "hooks", "a", "b"), { recursive: true });
					symlinkSync(outside, join(git, "hooks", "a\\b"));
					symlinkSync("../hooks/a\\b", join(git, top, "to"));
				},
			},
			{
				name: "a link through one of an unwalked folder that leads on by a backslash",
				plant: (git, top, outside) => {
					mkdirSync(join(git, top), { recursive: true });
					mkdirSync(join(git, "hooks", "a", "b"), { recursive: true });
					symlinkSync(outside, join(git, "hooks", "a\\b"));
					symlinkSync("a\\b", join(git, "hooks", "on"));
					symlinkSync("../hooks/on", join(git, top, "to"));
				},
			},
			{
				name: "a link through one that leads on by bytes that are not UTF-8",
				plant: (git, top, outside) => {
					mkdirSync(join(git, top), { recursive: true });
					mkdirSync(join(git, "hooks", "caf\ufffd"), { recursive: true });
					symlinkSync(outside, at(git, "hooks", LATIN1));
					symlinkSync(LATIN1, join(git, "hooks", "on"));
					symlinkSync("../hooks/on", join(git, top, "to"));
				},
			},
		];

		for (const odd of ODD_LINKS) {
			test(`refuses ${odd.name}`, async () => {
				const { git, outside } = await gitDir();
				odd.plant(git, top, outside);
				const refusal = await walk(git);
				expect(refusal?.reason).toBe("git-odd-path");
				expect(refusal?.message).toContain("backslash");
			});
		}

		test("refuses a link in or to such a name also where it stays inside", async () => {
			for (const plant of [
				(git: string) => {
					mkdirSync(at(git, top, LATIN1, "deeper"), { recursive: true });
					symlinkSync("deeper", at(git, top, LATIN1, "same"));
				},
				(git: string) => {
					mkdirSync(join(git, top, "a\\b"), { recursive: true });
					symlinkSync("a\\b", join(git, top, "in"));
				},
			]) {
				const { git } = await gitDir();
				mkdirSync(join(git, top), { recursive: true });
				plant(git);
				expect((await walk(git))?.reason).toBe("git-odd-path");
			}
		});

		test("takes folders and files with such names, which no link passes", async () => {
			const { git } = await gitDir();
			mkdirSync(at(git, top, LATIN1, "deeper"), { recursive: true });
			writeFileSync(at(git, top, LATIN1, "deeper", LATIN1), "x\n");
			mkdirSync(join(git, top, "a\\b", "c"), { recursive: true });
			writeFileSync(join(git, top, "a\\b", "c", "d\\e"), "x\n");
			expect(await walk(git)).toBeNull();
		});

		test("says what is wrong with a link that stays inside and leads to nothing", async () => {
			for (const [target, reason, words] of [
				["nowhere/at-all", "git-part-dangling", "leads to nothing"],
				["../config/on", "git-part-through", "passes through a file"],
				["loop", "link-loop", "go round"],
			] as const) {
				const { git } = await gitDir();
				mkdirSync(join(git, top), { recursive: true });
				writeFileSync(join(git, "config"), "");
				symlinkSync(target, join(git, top, "loop"));
				const refusal = await walk(git);
				expect([target, refusal?.reason]).toEqual([target, reason]);
				expect(refusal?.message).toContain(words);
				expect(refusal?.message).not.toContain("outside");
				expect(refusal?.message).not.toContain("permission");
			}
		});

		test("says a link leads outside where what it leads to is outside, there or not", async () => {
			const { git, outside } = await gitDir();
			writeFileSync(join(outside, "file"), "");
			for (const target of [
				"/nonexistent/mfw",
				join(outside, "file", "on"),
				outside,
			]) {
				mkdirSync(join(git, top), { recursive: true });
				symlinkSync(target, join(git, top, "out"));
				expect((await walk(git))?.reason).toBe("git-part-linked");
				rmSync(join(git, top, "out"));
			}
		});

		test("says it could not look through a link where a folder on the way may not be searched", async () => {
			const { git, outside } = await gitDir();
			mkdirSync(join(git, top), { recursive: true });
			const shut = join(outside, "shut");
			mkdirSync(shut);
			symlinkSync(join(shut, "on"), join(git, top, "to"));
			chmodSync(shut, 0o600);
			locked.push(shut);
			const refusal = await walk(git);
			expect(refusal?.reason).toBe("git-part-unread");
			expect(errorText(refusal)).toContain("EACCES");
		});

		test("says it could not read a folder, which one, and how to fix that", async () => {
			const { git } = await gitDir();
			const shut = join(git, top, "shut");
			mkdirSync(shut, { recursive: true });
			chmodSync(shut, 0);
			locked.push(shut);
			// The control: this is not a run that reads everything anyway.
			expect(() => readdirSync(shut)).toThrow("EACCES");
			const refusal = await walk(git);
			expect(refusal?.reason).toBe("git-part-unread");
			expect(refusal?.facts.path).toBe(shut);
			expect(refusal?.message).toContain("mfw could not read");
			expect(refusal?.message).toContain("read and search permission");
			expect(errorText(refusal)).toContain("EACCES");
		});

		test("says so too for a folder that may be listed and not searched", async () => {
			const { git, outside } = await gitDir();
			const half = join(git, top, "half");
			mkdirSync(half, { recursive: true });
			symlinkSync(outside, join(half, "out"));
			chmodSync(half, 0o400);
			locked.push(half);
			expect((await walk(git))?.reason).toBe("git-part-unread");
		});
	});
}

describe("a folder that a listing named and that could not be listed", () => {
	const missing = Object.assign(new Error("no such file or directory"), {
		code: "ENOENT",
	});

	test("is passed over only where it is gone, or a file now", async () => {
		const { git } = await gitDir();
		writeFileSync(join(git, "a-file"), "x\n");
		for (const name of ["gone", "a-file"]) {
			expect(unlisted(at(git, name), missing)).toBeNull();
		}
	});

	test("is refused in mfw's words where a folder above it turned into a file meanwhile", async () => {
		const { git } = await gitDir();
		writeFileSync(join(git, "a-file"), "x\n");
		const refusal = unlisted(at(git, "a-file", "below"), missing);
		expect(refusal?.reason).toBe("git-part-unread");
		expect(errorText(refusal)).toContain("ENOTDIR");
	});

	test("is refused where it is there all the same, or something is in its place", async () => {
		const { git } = await gitDir();
		symlinkSync("/nonexistent/mfw", join(git, "now-a-link"));
		for (const name of ["objects", "now-a-link"]) {
			expect(unlisted(at(git, name), missing)?.reason).toBe("git-part-unread");
		}
	});
});

describe("which walk goes where", () => {
	test("the one before a command leaves the stores alone", async () => {
		for (const store of ["lfs", "annex"]) {
			const { git, outside } = await gitDir();
			mkdirSync(join(git, store, "objects"), { recursive: true });
			symlinkSync(outside, join(git, store, "objects", "ab"));
			const shut = join(git, store, "shut");
			mkdirSync(shut);
			chmodSync(shut, 0);
			locked.push(shut);
			expect([store, perCommand(git)]).toEqual([store, null]);
		}
	});

	test("a store that is itself a link out is refused before a command", async () => {
		for (const store of ["lfs", "annex"]) {
			const { git, outside } = await gitDir();
			symlinkSync(outside, join(git, store));
			expect(perCommand(git)?.reason).toBe("git-part-linked");
		}
	});

	test("the one through the stores sees both of them, in a linked worktree's common directory too", async () => {
		for (const store of ["lfs", "annex"]) {
			const { git, outside } = await gitDir();
			const part = join(git, "worktrees", "side");
			mkdirSync(part, { recursive: true });
			mkdirSync(join(git, store, "a", "b"), { recursive: true });
			symlinkSync(outside, join(git, store, "a", "b", "out"));
			expect((await storeRefusal(part, git))?.reason).toBe("git-part-linked");
			expect(await storeRefusal(part, part)).toBeNull();
		}
	});

	test("a link in a store into a folder not walked before a command is followed", async () => {
		const { git, outside } = await gitDir();
		mkdirSync(join(git, "modules", "m"), { recursive: true });
		symlinkSync(outside, join(git, "modules", "m", "out"));
		mkdirSync(join(git, "lfs"));
		symlinkSync("../modules", join(git, "lfs", "objects"));
		expect((await stores(git))?.facts.path).toBe(
			join(git, "modules", "m", "out"),
		);
	});

	test("links that go round inside the git directory end", async () => {
		const { git } = await gitDir();
		mkdirSync(join(git, "lfs", "a"), { recursive: true });
		symlinkSync("..", join(git, "lfs", "up"));
		symlinkSync("../..", join(git, "lfs", "a", "top"));
		symlinkSync("../objects", join(git, "lfs", "objects"));
		expect(await stores(git)).toBeNull();
	});
});

describe("the walk through the stores", () => {
	async function many(folders: number): Promise<string> {
		const { git } = await gitDir();
		for (let i = 0; i < folders; i++) {
			mkdirSync(join(git, "annex", "objects", String(i)), { recursive: true });
		}
		return git;
	}

	test("lets others have the thread while it goes", async () => {
		const git = await many(600);
		let turns = 0;
		let going = true;
		const turn = () => {
			turns++;
			if (going) setImmediate(turn);
		};
		setImmediate(turn);
		expect(await stores(git)).toBeNull();
		going = false;
		expect(turns).toBeGreaterThan(0);
	});

	// Bun 1.3.13 keeps every byte path given to an asynchronous `readdir`: a
	// server that attached a large store again and again grew until it crawled.
	test("keeps nothing of a walk once it has ended", async () => {
		const git = await many(2000);
		const held = () => {
			Bun.gc(true);
			return heapStats().objectTypeCounts.Uint8Array ?? 0;
		};
		await stores(git);
		const before = held();
		for (let i = 0; i < 3; i++) expect(await stores(git)).toBeNull();
		expect(held() - before).toBeLessThan(500);
	});

	test("lets others have the thread among the links of one large folder", async () => {
		const { git } = await gitDir();
		const store = join(git, "annex", "objects");
		mkdirSync(join(store, "to"), { recursive: true });
		for (let i = 0; i < 20_000; i++) symlinkSync("to", join(store, `l${i}`));
		let longest = 0;
		let last = performance.now();
		let going = true;
		const turn = () => {
			const now = performance.now();
			longest = Math.max(longest, now - last);
			last = now;
			if (going) setImmediate(turn);
		};
		setImmediate(turn);
		const start = performance.now();
		expect(await stores(git)).toBeNull();
		turn();
		going = false;
		// Never most of the walk in one go, however slow the machine is.
		expect(longest).toBeLessThan((performance.now() - start) / 2);
	});

	// A copied project: many empty folders below one whose name only its bytes
	// give, so each is read on the thread and none has anything to look at.
	test("lets others have the thread among many folders that hold nothing", async () => {
		const { git } = await gitDir();
		const top = at(git, "annex", LATIN1);
		mkdirSync(top, { recursive: true });
		for (let i = 0; i < 20_000; i++) {
			mkdirSync(Buffer.concat([top, Buffer.from(`/d${i}`)]));
		}
		let longest = 0;
		let last = performance.now();
		let going = true;
		const turn = () => {
			const now = performance.now();
			longest = Math.max(longest, now - last);
			last = now;
			if (going) setImmediate(turn);
		};
		setImmediate(turn);
		const start = performance.now();
		expect(await stores(git)).toBeNull();
		turn();
		going = false;
		expect(longest).toBeLessThan((performance.now() - start) / 2);
	});

	/** A store of `names` folders, and what a read of each is made to wait for. */
	async function slow(names: string[]) {
		const { git, outside } = await gitDir();
		for (const name of names) {
			mkdirSync(join(git, "lfs", "objects", name), { recursive: true });
		}
		return { git, outside };
	}
	const never = new Promise<void>(() => {});
	const hangsAt = (name: string) => async (folder: Buffer) => {
		if (folder.toString().endsWith(`/${name}`)) await never;
	};
	const walking = (
		git: string,
		still: number,
		watch: Parameters<typeof storeRefusal>[3],
	) => storeRefusal(git, git, { ...STORE_LIMITS, stillMs: still }, watch);

	// A read that never returns would have every later walk wait for ever.
	test("gives up, and says why, where it makes no progress, and lets the next go", async () => {
		const stuck = await slow(["a", "hang"]);
		const clean = await slow(["a"]);
		const said: string[] = [];
		const first = walking(stuck.git, 100, { before: hangsAt("hang") });
		const second = walking(clean.git, 100, {
			queued: () => said.push("waits"),
		});
		expect(said).toEqual(["waits"]);
		const refusal = await first;
		expect(refusal?.reason).toBe("git-store-stalled");
		expect(refusal?.facts.path).toEndWith("/hang");
		expect(errorText(refusal)).toContain("no progress");
		expect(await second).toBeNull();
		await walking(clean.git, 100, { queued: () => said.push("again") });
		expect(said).toEqual(["waits"]);
	});

	test("ends with what it found where another read of it never returns", async () => {
		const { git, outside } = await slow(["hang", "z"]);
		symlinkSync(outside, join(git, "lfs", "objects", "z", "out"));
		const refusal = await walking(git, 100, { before: hangsAt("hang") });
		expect(refusal?.reason).toStartWith("git-");
	});

	test("goes on for as long as it makes progress", async () => {
		const names = Array.from({ length: 12 }, (_, i) => `d${i}`);
		const { git } = await slow(names);
		let wait = Promise.resolve();
		const refusal = await walking(git, 100, {
			// One folder after another, each well within the time, together past it.
			before: () => {
				wait = wait.then(() => Bun.sleep(25));
				return wait;
			},
		});
		expect(refusal).toBeNull();
	});

	// Several walks at once kept the thread for far longer than one does.
	test("is one walk at a time, in the order asked, also after one is refused", async () => {
		const large = await many(2000);
		const { git: broken, outside } = await gitDir();
		mkdirSync(join(broken, "lfs"));
		symlinkSync(outside, join(broken, "lfs", "out"));
		const ended: string[] = [];
		const walk = (name: string, git: string) =>
			stores(git).then((r) => {
				ended.push(`${name} ${r?.reason ?? "clean"}`);
			});
		await Promise.all([
			walk("large", large),
			walk("broken", broken),
			walk("gone", join(outside, "none")),
			walk("last", broken),
		]);
		expect(ended).toEqual([
			"large clean",
			"broken git-part-linked",
			"gone git-part-unread",
			"last git-part-linked",
		]);
	});

	test("refuses, and says a way out, where it would not end within its bounds", async () => {
		const git = await many(40);
		for (const limits of [
			{ ...STORE_LIMITS, entries: 10 },
			{ ...STORE_LIMITS, waiting: 10 },
		]) {
			const refusal = await storeRefusal(git, git, limits);
			expect(refusal?.reason).toBe("git-store-unfinished");
			expect(refusal?.message).toContain("gave up");
			expect(refusal?.message).toContain("Fix:");
		}
		expect(
			await storeRefusal(git, git, { entries: 100, waiting: 100 }),
		).toBeNull();
	});

	test("goes through every folder before it says nothing stands against them", async () => {
		const { git, outside } = await gitDir();
		for (let i = 0; i < 200; i++) {
			mkdirSync(join(git, "lfs", "objects", String(i), "x"), {
				recursive: true,
			});
		}
		for (const i of [0, 57, 199]) {
			const link = join(git, "lfs", "objects", String(i), "x", "out");
			symlinkSync(outside, link);
			expect((await stores(git))?.facts.path).toBe(link);
			Bun.spawnSync(["rm", link]);
		}
		expect(await stores(git)).toBeNull();
	});
});
