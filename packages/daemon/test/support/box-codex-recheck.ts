/**
 * Run only in the hostile box (hostile-box.ts). The two places where mfw looks
 * at a path a second time, right before it acts on it:
 *
 * - deleting a lent config dir, asked for by a launch that is being discarded,
 *   with a link on the way that was not there when the launch was made, and
 *   with a folder that is no lent dir at all;
 * - moving a bad entry aside, with the folder it goes into swapped for a link
 *   after the first look and before the move. The one thing mfw does between
 *   the two that can be caught in the act is giving a closed directory left as
 *   the login its owner's access back.
 *
 * And the folder of the lane's records, swapped for a link into another home's
 * after a call began: before the lock is taken, and before each removal of a
 * record by its fixed name.
 *
 * Prints one `CASE` line for each.
 */
import { provenBoxed } from "./hostile-box.ts";

const scratch = provenBoxed();

import { spyOn } from "bun:test";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { join, resolve } from "node:path";

const SRC = resolve(import.meta.dir, "../../src/containment");
const lane = await import(join(SRC, "codex-checkout.ts"));
const fleet = await import(join(SRC, "fleet-config.ts"));

const {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} = fs;

const put = (dir: string, name = "keep-me.txt") => {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	writeFileSync(join(dir, name), "the owner's\n");
};
const names = (dir: string) =>
	existsSync(dir) ? readdirSync(dir).sort() : null;
const print = (row: Record<string, unknown>) =>
	console.log(`CASE ${JSON.stringify(row)}`);

/** A launch that was lent a config dir, being discarded. */
const discard = (home: string, root: string, base: string) => {
	const dir = join(base, "launch");
	mkdirSync(dir, { recursive: true });
	fleet.discardFleetLaunch({
		mounts: { cli: "codex", root, lent: true, readOnly: [], private: [] },
		dir,
		mfwHome: home,
	});
};

{
	const base = join(scratch, "delete-linked");
	const home = join(base, "mfw");
	const uuid = randomUUID();
	const below = `agents/codex/checkout/${uuid}`;
	const root = join(home, below, "root");
	mkdirSync(root, { recursive: true, mode: 0o700 });
	// Another home's lent dir of the same name, with something in it.
	const theirs = join(base, "other-home", below);
	put(theirs);
	put(join(theirs, "root"), "their-file.txt");
	renameSync(
		join(home, "agents/codex/checkout"),
		join(home, "agents/codex/checkout.aside"),
	);
	symlinkSync(
		join(base, "other-home/agents/codex/checkout"),
		join(home, "agents/codex/checkout"),
	);
	discard(home, root, base);
	print({
		name: "a lent dir reached through a link",
		theirs: names(theirs),
		theirRoot: names(join(theirs, "root")),
	});
}

{
	const base = join(scratch, "delete-stranger");
	const home = join(base, "mfw");
	mkdirSync(home, { recursive: true, mode: 0o700 });
	const precious = join(base, "precious");
	put(precious);
	put(join(precious, "work"));
	discard(home, join(precious, "work"), base);
	print({
		name: "a folder that is no lent dir",
		theirs: names(precious),
		theirRoot: names(join(precious, "work")),
	});
}

{
	const base = join(scratch, "set-aside");
	const home = join(base, "mfw");
	const uuid = randomUUID();
	const root = join(home, "agents/codex/checkout", uuid, "root");
	const loginDir = join(home, "agents/codex/login");
	for (const dir of [root, loginDir])
		mkdirSync(dir, { recursive: true, mode: 0o700 });
	writeFileSync(join(loginDir, "auth.json"), "MADE-UP\n", { mode: 0o600 });
	const ticket = lane.acquireCodexLogin(home, { what: "task", runId: "r1" });
	lane.lendCodexLogin(home, ticket, root);
	// What the run left as the login: a directory it closed to everyone.
	rmSync(join(root, "auth.json"));
	put(join(root, "auth.json/inner"));
	fs.chmodSync(join(root, "auth.json"), 0o000);

	const id = JSON.parse(
		fs.readFileSync(
			join(home, "agents-state/fleet/codex.checkout.json"),
			"utf8",
		),
	).id as string;
	const aside = join(home, "agents/codex/set-aside", id);
	const elsewhere = join(base, "elsewhere");
	mkdirSync(elsewhere, { recursive: true, mode: 0o700 });
	let swapped = 0;
	const chmod = fs.chmodSync;
	const spy = spyOn(fs, "chmodSync").mockImplementation(((
		path: string,
		mode: number,
	) => {
		chmod(path, mode);
		// By then the folder it goes into is made and has passed its first look.
		if (String(path).startsWith("/proc/self/fd/") && existsSync(aside)) {
			if (swapped++ === 0) {
				renameSync(aside, `${aside}.aside`);
				symlinkSync(elsewhere, aside);
			}
		}
	}) as never);
	let said: unknown;
	try {
		said = lane.releaseCodexLogin(home, ticket);
	} catch (err) {
		said = `THREW ${(err as Error).name}: ${(err as Error).message}`;
	} finally {
		spy.mockRestore();
	}
	const there = (path: string) => {
		try {
			lstatSync(path);
			return true;
		} catch {
			return false;
		}
	};
	const stayed = there(join(root, "auth.json"));
	const movedElsewhere = names(elsewhere);
	// With a real folder back there, the next look sets it aside where it belongs.
	rmSync(aside);
	mkdirSync(aside, { mode: 0o700 });
	lane.recoverCodexCheckout(home);
	print({
		name: "the folder a bad entry goes into, swapped before the move",
		swapped,
		said,
		elsewhere: movedElsewhere,
		stayed,
		later: names(aside),
		recordThere: there(join(home, "agents-state/fleet/codex.checkout.json")),
	});
}
/**
 * A home whose folder of records is plain, and another home's beside it with a
 * file of every name the lane removes. `arm(on, path)` swaps the folder for a
 * link into the other, right after the first `on` of `path` that follows.
 */
function records(name: string) {
	const base = join(scratch, name);
	const home = join(base, "mfw");
	const mine = join(home, "agents-state");
	const theirs = join(base, "decoy/agents-state");
	mkdirSync(join(mine, "fleet"), { recursive: true, mode: 0o700 });
	mkdirSync(join(theirs, "fleet"), { recursive: true, mode: 0o700 });
	const login = join(home, "agents/codex/login");
	mkdirSync(login, { recursive: true, mode: 0o700 });
	writeFileSync(join(login, "auth.json"), "MADE-UP\n", { mode: 0o600 });
	let swapped = 0;
	const arm = (on: "lstatSync" | "readFileSync", path: string) => {
		const real = (on === "lstatSync" ? fs.lstatSync : fs.readFileSync) as (
			...args: unknown[]
		) => unknown;
		return spyOn(fs, on).mockImplementation(((...args: unknown[]) => {
			const out = real(...args);
			if (String(args[0]) === path && swapped++ === 0) {
				renameSync(mine, `${mine}.aside`);
				symlinkSync(theirs, mine);
			}
			return out;
		}) as never);
	};
	const put = (file: string, text: string) =>
		writeFileSync(join(theirs, "fleet", file), text);
	const left = () =>
		Object.fromEntries(
			readdirSync(join(theirs, "fleet"))
				.sort()
				.map((file) => [
					file,
					fs.readFileSync(join(theirs, "fleet", file), "utf8"),
				]),
		);
	const attempt = (act: () => unknown) => {
		try {
			act();
			return "went through";
		} catch (err) {
			return `${(err as Error).name}: ${(err as Error).message}`;
		}
	};
	return {
		home,
		/** A record of the home, wherever the home's own folder is by then. */
		kept: (file: string) => existsSync(join(`${mine}.aside`, "fleet", file)),
		arm,
		put,
		left,
		attempt,
		swapped: () => swapped,
	};
}

{
	const at = records("swap-notice");
	const file = "codex.notice.json";
	writeFileSync(join(at.home, "agents-state/fleet", file), "mine\n");
	at.put(file, "theirs\n");
	// As the call has just seen that the folder is a plain one.
	const spy = at.arm("lstatSync", join(at.home, "agents-state/fleet"));
	const said = at.attempt(() => lane.clearCodexNotice(at.home));
	spy.mockRestore();
	print({
		name: "the notice",
		swapped: at.swapped(),
		said,
		decoy: at.left(),
		kept: at.kept(file),
	});
}

{
	const at = records("swap-reservation");
	const file = "codex.waiting.json";
	lane.reserveCodexLogin(at.home, "reviewer");
	at.put(file, "theirs\n");
	// Under the lock, as the new holder is about to be written down.
	const spy = at.arm("readFileSync", `/proc/${process.pid}/stat`);
	const said = at.attempt(() =>
		lane.acquireCodexLogin(at.home, { what: "brain" }),
	);
	spy.mockRestore();
	print({
		name: "the list of who waits",
		swapped: at.swapped(),
		said,
		decoy: at.left(),
		kept: at.kept(file),
		recordWritten: at.kept("codex.checkout.json"),
	});
}

{
	const at = records("swap-claim");
	const file = "codex.checkout.json";
	lane.claimCodexLogin(at.home, { what: "task", runId: "r1" });
	const record = join(at.home, "agents-state/fleet", file);
	const text = fs.readFileSync(record, "utf8");
	at.put(file, text);
	// Under the lock, as the claim has just been read.
	const spy = at.arm("readFileSync", record);
	lane.releaseCodexClaim(at.home, "r1");
	spy.mockRestore();
	print({
		name: "an unused claim",
		swapped: at.swapped(),
		decoy: { same: at.left()[file] === text, files: Object.keys(at.left()) },
		kept: at.kept(file),
	});
}

{
	const at = records("swap-before-lock");
	lane.claimCodexLogin(at.home, { what: "task", runId: "r1" });
	const record = join(at.home, "agents-state/fleet/codex.checkout.json");
	rmSync(join(at.home, "agents-state/fleet/codex.lane.db"));
	// As the call has seen there is a record, before it takes the lock.
	const spy = at.arm("lstatSync", record);
	lane.releaseCodexClaim(at.home, "r1");
	spy.mockRestore();
	print({
		name: "the folder of records, before the lock",
		swapped: at.swapped(),
		decoy: at.left(),
		kept: at.kept("codex.checkout.json"),
	});
}
/**
 * A folder above the home becomes a link while the login is being taken back,
 * so that every path of the home leads into another home with a record mfw
 * could believe. At two moments: as the lent dir is given its owner's access
 * back, and just after the login has moved.
 */
for (const moment of ["reopen", "moved"] as const) {
	const base = join(scratch, `parent-${moment}`);
	const home = join(base, "real/mfw");
	const decoy = join(base, "decoy/mfw");
	const uuid = randomUUID();
	const below = `agents/codex/checkout/${uuid}/root`;
	for (const at of [home, decoy])
		for (const dir of [below, "agents/codex/login", "agents-state/fleet"])
			mkdirSync(join(at, dir), { recursive: true, mode: 0o700 });
	writeFileSync(join(home, "agents/codex/login/auth.json"), "MADE-UP\n", {
		mode: 0o600,
	});
	const ticket = lane.acquireCodexLogin(home, { what: "task", runId: "r1" });
	lane.lendCodexLogin(home, ticket, join(home, below));
	const record = "agents-state/fleet/codex.checkout.json";
	fs.writeFileSync(
		join(decoy, record),
		fs.readFileSync(join(home, record), "utf8"),
	);
	writeFileSync(join(decoy, below, "auth.json"), "DECOY\n", { mode: 0o600 });
	const everything = (dir: string): string[] =>
		readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
			const path = join(dir, entry.name);
			return entry.isDirectory()
				? [`${path}/`, ...everything(path)]
				: [`${path} ${fs.readFileSync(path, "utf8")}`];
		});
	const before = everything(decoy).sort().join("\n");
	if (moment === "reopen") fs.chmodSync(join(home, below), 0o500);
	let swapped = 0;
	const swap = () => {
		if (swapped++ > 0) return;
		renameSync(join(base, "real"), join(base, "real.aside"));
		symlinkSync(join(base, "decoy"), join(base, "real"));
	};
	const chmod = fs.chmodSync;
	const rename = fs.renameSync;
	const spy =
		moment === "reopen"
			? spyOn(fs, "chmodSync").mockImplementation(((
					path: string,
					mode: number,
				) => {
					chmod(path, mode);
					if (String(path).startsWith("/proc/self/fd/")) swap();
				}) as never)
			: spyOn(fs, "renameSync").mockImplementation(((
					from: never,
					to: never,
				) => {
					rename(from, to);
					if (String(from).startsWith("/proc/self/fd/")) swap();
				}) as never);
	let said: unknown;
	try {
		said = lane.releaseCodexLogin(home, ticket, () => []);
	} catch (err) {
		said = `THREW ${(err as Error).name}: ${(err as Error).message}`;
	} finally {
		spy.mockRestore();
	}
	const own = join(base, "real.aside/mfw");
	print({
		name: `a folder above the home, ${moment}`,
		swapped,
		said,
		decoySame: everything(decoy).sort().join("\n") === before,
		// The one login of the home: where it is stored, or still lent.
		login: ["agents/codex/login/auth.json", `${below}/auth.json`].filter((at) =>
			existsSync(join(own, at)),
		).length,
	});
}
console.log("DONE");
process.exit(0);
