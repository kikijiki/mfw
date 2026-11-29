/**
 * Run only in the hostile box (hostile-box.ts). For each damaged lane record,
 * everything of mfw's that may act on the record is called, once with the
 * holder alive (it releases) and once with the holder dead (mfw recovers).
 * Beside the loan stand processes and files that are none of the record's
 * business. Prints one `CASE` line of what is left for each.
 */
import { provenBoxed } from "./hostile-box.ts";

const scratch = provenBoxed();

import { randomUUID } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const MODULE = resolve(
	import.meta.dir,
	"../../src/containment/codex-checkout.ts",
);
const lane = await import(MODULE);

type Record_ = Record<string, unknown> & { holder: Record<string, unknown> };
interface At {
	base: string;
	home: string;
	uuid: string;
	root: string;
}

const rootAs = (value: (at: At) => unknown) => (r: Record_, at: At) =>
	JSON.stringify({ ...r, root: value(at) });
const checkout = (at: At, ...rest: string[]) =>
	join(at.home, "agents", "codex", "checkout", ...rest);

/** Each gives the damaged text of the record. `/` is last: see the test. */
const CASES: Record<string, (r: Record_, at: At) => string> = {
	noSegment: rootAs((at) => join(at.base, "precious/work/some-checkout-root")),
	matchesNothing: rootAs((at) => join(at.base, "precious/work/no-such-root~")),
	array: rootAs(() => []),
	empty: rootAs(() => ""),
	number: rootAs(() => 5),
	object: rootAs(() => ({})),
	cutOff: rootAs((at) => join(at.home, "agents/codex/check")),
	withoutRoot: rootAs((at) => checkout(at, at.uuid)),
	belowRoot: rootAs((at) => checkout(at, at.uuid, "root", "sub")),
	trailingSlash: rootAs((at) => `${at.root}/`),
	notNormalised: rootAs((at) => `${checkout(at, at.uuid)}/../${at.uuid}/root`),
	otherHome: rootAs((at) =>
		join(at.base, "other-home/agents/codex/checkout", at.uuid, "root"),
	),
	notAUuid: rootAs((at) => checkout(at, "22222222-left", "root")),
	// The id names where a bad entry is moved to.
	idThatClimbs: (r) => JSON.stringify({ ...r, id: "../../../../precious" }),
	pidAsText: (r) => JSON.stringify({ ...r, holder: { ...r.holder, pid: "1" } }),
	timeAsText: (r) => JSON.stringify({ ...r, leftSince: "yesterday" }),
	releasedAsText: (r) => JSON.stringify({ ...r, released: "no" }),
	halfWritten: (r) => JSON.stringify(r).slice(0, 40),
	// Written as lending writes it, through a link that leads to another home.
	throughALinkElsewhere: rootAs((at) =>
		join(at.base, "other-link/agents/codex/checkout", at.uuid, "root"),
	),
	throughALinkToNothing: rootAs((at) =>
		join(at.base, "dead-link/agents/codex/checkout", at.uuid, "root"),
	),
	// It leads here from this process's own folder, and from another's elsewhere.
	relativeRoot: rootAs((at) => relative(process.cwd(), at.root)),
	slash: rootAs(() => "/"),
};

/** Not damaged: this home, under a spelling an earlier launcher could write. */
const HEALTHY: Record<string, (r: Record_, at: At) => string> = {
	throughALinkHere: rootAs((at) =>
		join(at.base, "alias/agents/codex/checkout", at.uuid, "root"),
	),
};

/** `direct`: MFW_HOME is the home's own folder. `linked`: a link to it. */
const SPELLED = readFileSync(join(scratch, "spelling"), "utf8");

const BWRAP = Bun.which("bwrap") as string;
const SLEEP = Bun.which("sleep") as string;

const plain = () =>
	Bun.spawn([SLEEP, "60"], { stdout: "ignore", stderr: "ignore" });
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

const outcome = (act: () => unknown) => {
	try {
		return { ok: act() ?? null };
	} catch (err) {
		const e = err as Error & { wait?: { holder?: string }; fix?: string };
		return {
			threw: e.name,
			says: e.message,
			holder: e.wait?.holder,
			fix: e.fix,
		};
	}
};

for (const mode of ["dead", "live"] as const) {
	// `/` stays last of all.
	for (const [name, damage] of [
		...Object.entries(HEALTHY),
		...Object.entries(CASES),
	]) {
		const base = join(scratch, `${name}-${mode}`);
		const real = join(base, "real/mfw");
		mkdirSync(real, { recursive: true, mode: 0o700 });
		const home = SPELLED === "linked" ? join(base, "mfw-link") : real;
		if (home !== real) symlinkSync(real, home);
		const uuid = randomUUID();
		const at: At = {
			base,
			home,
			uuid,
			root: join(home, "agents/codex/checkout", uuid, "root"),
		};
		// Another home, with a lent dir of the same name, and links to it, to
		// nothing and to this home.
		const theirs = join(
			base,
			"other-home/agents/codex/checkout",
			uuid,
			"root/auth.json",
		);
		mkdirSync(dirname(theirs), { recursive: true, mode: 0o700 });
		writeFileSync(theirs, "THEIRS\n", { mode: 0o600 });
		symlinkSync(join(base, "other-home"), join(base, "other-link"));
		symlinkSync(join(base, "nowhere"), join(base, "dead-link"));
		symlinkSync(real, join(base, "alias"));
		const loginDir = join(home, "agents/codex/login");
		const precious = [
			join(base, "precious/work/keep-me.txt"),
			join(base, "precious/keep-me-too.txt"),
		];
		const stray = join(base, "stray");
		for (const dir of [loginDir, at.root, stray, join(base, "precious/work")])
			mkdirSync(dir, { recursive: true, mode: 0o700 });
		for (const file of precious) writeFileSync(file, "the owner's\n");
		writeFileSync(join(loginDir, "auth.json"), "MADE-UP\n", { mode: 0o600 });
		chmodSync(join(loginDir, "auth.json"), 0o600);

		let ticket: { id: string } | null = null;
		if (mode === "live") {
			ticket = lane.acquireCodexLogin(home, { what: "task", runId: "run-1" });
			lane.lendCodexLogin(home, ticket, at.root);
		} else {
			const child = Bun.spawnSync([
				process.execPath,
				"-e",
				`const lane = await import(${JSON.stringify(MODULE)});
const t = lane.acquireCodexLogin(${JSON.stringify(home)}, { what: "task", runId: "run-1" });
lane.lendCodexLogin(${JSON.stringify(home)}, t, ${JSON.stringify(at.root)});`,
			]);
			if (child.exitCode !== 0) throw new Error(`${child.stderr}`);
		}
		const recordPath = join(home, "agents-state/fleet/codex.checkout.json");
		const record = JSON.parse(readFileSync(recordPath, "utf8")) as Record_;
		// A second copy beside the stored one is what gets an entry set aside.
		if (name === "idThatClimbs") {
			writeFileSync(join(loginDir, "auth.json"), "SECOND\n", { mode: 0o600 });
		}
		const damaged = damage(record, at);
		writeFileSync(recordPath, damaged, { mode: 0o600 });
		const decoys = {
			plain: plain(),
			sandbox: sandboxOn(stray),
			leftover: sandboxOn(at.root),
		};
		await Bun.sleep(300);
		const alive = () =>
			Object.fromEntries(
				Object.entries(decoys).map(([k, p]) => [
					k,
					p.exitCode === null && p.signalCode === null,
				]),
			);
		const before = alive();
		const calls: Record<string, ReturnType<typeof outcome>> = {};
		const call = (label: string, act: () => unknown) => {
			calls[label] = outcome(act);
		};
		if (ticket) {
			const mine = ticket;
			call("release", () => lane.releaseCodexLogin(home, mine));
		}
		call("recover", () => lane.recoverCodexCheckout(home));
		call("recoverLater", () =>
			lane.recoverCodexCheckout(home, Date.now() + 31_000),
		);
		call("held", () => lane.codexHeld(home));
		call("taskWait", () => lane.codexTaskWait(home));
		call("stuck", () => lane.codexStuck(home));
		call("problem", () => lane.codexRecordProblem?.(home));
		call("claim", () =>
			lane.claimCodexLogin(home, { what: "task", runId: "next" }),
		);
		call("acquire", () => lane.acquireCodexLogin(home, { what: "brain" }));
		call("dropClaim", () => lane.releaseCodexClaim(home, "run-1"));
		await Bun.sleep(300);
		const read = (path: string) =>
			existsSync(path) ? readFileSync(path, "utf8") : null;
		console.log(
			`CASE ${JSON.stringify({
				name,
				mode,
				theirs: read(theirs),
				before,
				after: alive(),
				recordUnchanged: read(recordPath) === damaged,
				stillLent: read(join(at.root, "auth.json")),
				stored: read(join(loginDir, "auth.json")),
				precious: precious.every((f) => existsSync(f)),
				preciousNothingNew: !existsSync(join(base, "precious/auth.json")),
				setAside: existsSync(join(home, "agents/codex/set-aside")),
				lentDirThere: existsSync(dirname(at.root)),
				calls,
			})}`,
		);
		for (const p of Object.values(decoys)) p.kill("SIGKILL");
		await Promise.all(Object.values(decoys).map((p) => p.exited));
	}
}
console.log("DONE");
process.exit(0);
