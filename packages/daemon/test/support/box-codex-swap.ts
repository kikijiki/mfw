/**
 * Run only in the hostile box (hostile-box.ts). The record is sound when mfw
 * reads it; then, before mfw acts on it, a link or a folder on the way is
 * swapped for one that leads into another home laid out the same way. Two
 * moments: as a release asks who still has the lent dir, and as a recovery
 * says what it is about to end. Prints one `CASE` line for each.
 */
import { provenBoxed } from "./hostile-box.ts";

const scratch = provenBoxed();

import { randomUUID } from "node:crypto";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

const MODULE = resolve(
	import.meta.dir,
	"../../src/containment/codex-checkout.ts",
);
const lane = await import(MODULE);

const BWRAP = Bun.which("bwrap") as string;
const SLEEP = Bun.which("sleep") as string;
const sandboxOn = (dir: string) =>
	Bun.spawn(
		[
			BWRAP,
			"--unshare-all",
			"--unshare-user",
			"--die-with-parent",
			"--ro-bind",
			"/",
			"/",
			"--tmpfs",
			"/tmp",
			"--bind",
			dir,
			"/tmp/codex",
			"--proc",
			"/proc",
			"--",
			SLEEP,
			"60",
		],
		{ stdout: "ignore", stderr: "inherit" },
	);

/** Every entry of a tree and what each file holds; no link is followed. */
function tree(dir: string, out: string[] = []): string[] {
	for (const name of readdirSync(dir).sort()) {
		const path = join(dir, name);
		const st = lstatSync(path);
		if (st.isDirectory()) {
			out.push(`${path}/`);
			tree(path, out);
		} else {
			out.push(
				st.isFile() ? `${path} ${readFileSync(path, "utf8")}` : `${path} ->`,
			);
		}
	}
	return out;
}

interface At {
	real: string;
	link: string;
	decoy: string;
	uuid: string;
}

/** Put a link to the decoy's same place where `path` is, keeping what was there. */
const replace = (at: At, below: string) => {
	const path = join(at.real, below);
	renameSync(path, `${path}.aside`);
	symlinkSync(join(at.decoy, below), path);
};

const SWAPS: Record<string, (at: At) => void> = {
	homeLink: (at) => {
		rmSync(at.link);
		symlinkSync(at.decoy, at.link);
	},
	homeFolder: (at) => replace(at, ""),
	agentsFolder: (at) => replace(at, "agents"),
	lentFolder: (at) => replace(at, `agents/codex/checkout/${at.uuid}`),
	loginFolder: (at) => replace(at, "agents/codex/login"),
	// The folder of the records, plain until then.
	stateFolder: (at) => replace(at, "agents-state"),
	// The same folder as a link the owner made earlier, repointed.
	stateLink: (at) => {
		rmSync(join(at.real, "agents-state"));
		symlinkSync(join(at.decoy, "agents-state"), join(at.real, "agents-state"));
	},
};

/** Where `stateLink`'s earlier link leads: the folder the lane's records are in. */
const earlier = (base: string) => join(base, "moved/agents-state");

for (const when of ["release", "recover"] as const) {
	for (const [name, swap] of Object.entries(SWAPS)) {
		const base = join(scratch, `${name}-${when}`);
		const at: At = {
			real: join(base, "real/mfw"),
			link: join(base, "mfw-link"),
			decoy: join(base, "decoy/mfw"),
			uuid: randomUUID(),
		};
		const below = `agents/codex/checkout/${at.uuid}/root`;
		for (const dir of [
			join(at.real, "agents/codex/login"),
			join(at.real, below),
			join(at.decoy, "agents/codex/login"),
			join(at.decoy, below),
			join(at.decoy, "agents-state/fleet"),
			join(base, "stray"),
		])
			mkdirSync(dir, { recursive: true, mode: 0o700 });
		if (name === "stateLink") {
			mkdirSync(earlier(base), { recursive: true, mode: 0o700 });
			symlinkSync(earlier(base), join(at.real, "agents-state"));
		}
		symlinkSync(at.real, at.link);
		const stored = join(at.real, "agents/codex/login/auth.json");
		writeFileSync(stored, "MADE-UP\n", { mode: 0o600 });
		chmodSync(stored, 0o600);
		writeFileSync(join(at.decoy, below, "auth.json"), "DECOY\n", {
			mode: 0o600,
		});
		writeFileSync(
			join(at.decoy, "agents-state/fleet/codex.checkout.json"),
			"the decoy's record\n",
		);
		writeFileSync(join(at.decoy, "keep-me.txt"), "the owner's\n");

		const ticket = lane.acquireCodexLogin(at.link, {
			what: "task",
			runId: "run-1",
		});
		lane.lendCodexLogin(at.link, ticket, join(at.link, below));
		const decoys = {
			plain: Bun.spawn([SLEEP, "60"], { stdout: "ignore" }),
			stray: sandboxOn(join(base, "stray")),
		};
		let swapped = 0;
		const once = () => {
			if (swapped++ === 0) swap(at);
		};
		let leftover: Bun.Subprocess | null = null;
		let before: string[] = [];
		let said: unknown;
		try {
			if (when === "release") {
				await Bun.sleep(300);
				before = tree(join(base, "decoy"));
				said = lane.releaseCodexLogin(at.link, ticket, () => {
					once();
					return [];
				});
			} else {
				// A number no process has stands for what a release could not end.
				lane.releaseCodexLogin(at.link, ticket, () => [2 ** 22 + 7]);
				leftover = sandboxOn(join(at.real, below));
				await Bun.sleep(300);
				before = tree(join(base, "decoy"));
				const warn = console.warn;
				console.warn = once;
				try {
					said = lane.recoverCodexCheckout(at.link);
				} finally {
					console.warn = warn;
				}
			}
		} catch (err) {
			said = `THREW ${(err as Error).name}: ${(err as Error).message}`;
		}
		await Bun.sleep(300);
		const real = tree(join(base, "real"));
		console.log(
			`CASE ${JSON.stringify({
				name,
				when,
				swapped,
				said,
				decoyChanged: [
					...tree(join(base, "decoy")).filter((l) => !before.includes(l)),
					...before
						.filter((l) => !tree(join(base, "decoy")).includes(l))
						.map((l) => `gone: ${l}`),
				].map((l) => l.replace(base, "").slice(0, 120)),
				copies: real.filter((line) => line.endsWith(" MADE-UP\n")).length,
				stored: existsSync(stored) ? readFileSync(stored, "utf8") : null,
				recordThere: existsSync(
					join(
						name === "stateLink"
							? earlier(base)
							: join(at.real, "agents-state"),
						"fleet/codex.checkout.json",
					),
				),
				bystanders: Object.values(decoys).every(
					(p) => p.exitCode === null && p.signalCode === null,
				),
				leftoverAlive: leftover
					? leftover.exitCode === null && leftover.signalCode === null
					: null,
				dirname: dirname(stored),
			})}`,
		);
		for (const p of [
			...Object.values(decoys),
			...(leftover ? [leftover] : []),
		]) {
			p.kill("SIGKILL");
			await p.exited;
		}
	}
}
console.log("DONE");
process.exit(0);
