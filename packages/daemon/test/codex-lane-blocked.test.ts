/**
 * Whatever keeps the codex lane refused until the owner acts is never silent:
 * the claim is refused with the reason, the desk has what its note is made
 * from, `mfw agents status codex` fails and prints the fix, and doing what the
 * fix says ends it. Stand-in processes and made-up content only.
 */
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	setDefaultTimeout,
	spyOn,
	test,
} from "bun:test";
import { randomUUID } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { CodexLane } from "../src/codex-lane.ts";
import {
	acquireCodexLogin,
	CodexLoginBusyError,
	claimCodexLogin,
	codexHeld,
	codexLaneBlocked,
	codexRecordProblem,
	lendCodexLogin,
	readCodexHold,
	recoverCodexCheckout,
	releaseCodexLogin,
} from "../src/containment/codex-checkout.ts";
import { runAgentsCommand } from "../src/containment/fleet-cli.ts";
import {
	assertLoginFree,
	assertLoginUsable,
	checkFleetLogin,
	lendFleetLogin,
} from "../src/containment/fleet-config.ts";
import { writeCodexLoginKind } from "../src/containment/fleet-paths.ts";
import { refusalFix } from "../src/refusal-fix.ts";
import { diskFull, holdLaneLock, laneLock } from "./support/codex-faults.ts";
import { fakeLoginPath, seedFleetLogin } from "./support/fleet-login.ts";

// Every loan here is a dozen or more writes made durable one at a time (fsync),
// and on a busy disk a single one can take hundreds of milliseconds: more, all
// told, than the five seconds a test is given unless it says otherwise.
setDefaultTimeout(30_000);

const FIXTURES = resolve(import.meta.dir, "../../../.work/live-sandbox");
const MODULE = resolve(import.meta.dir, "../src/containment/codex-checkout.ts");

let base: string;
let home: string;
let warned: ReturnType<typeof spyOn<Console, "warn">>;
beforeEach(() => {
	mkdirSync(FIXTURES, { recursive: true });
	base = realpathSync(mkdtempSync(join(FIXTURES, "blocked-")));
	home = join(base, "mfw");
	mkdirSync(home, { mode: 0o700 });
	seedFleetLogin(home, "codex");
	warned = spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
	warned.mockRestore();
	// A case that failed half way may have left a folder closed.
	Bun.spawnSync(["chmod", "-R", "u+rwX", base]);
	rmSync(base, { recursive: true, force: true });
});

const at = (below: string) => join(home, below);
const record = () => at("agents-state/fleet/codex.checkout.json");
/** This file's own name: processes are matched by it across the whole machine. */
const LENT = randomUUID();
const lentDir = () => at(`agents/codex/checkout/${LENT}`);
const newRoot = () => {
	const root = join(lentDir(), "root");
	mkdirSync(root, { recursive: true, mode: 0o700 });
	return root;
};

/** Another process takes the login, lends it, and dies without a word. */
function dieHolding() {
	const root = newRoot();
	const script = join(base, "die.ts");
	writeFileSync(
		script,
		`import * as lane from ${JSON.stringify(MODULE)};
const t = lane.acquireCodexLogin(${JSON.stringify(home)}, { what: "task", runId: "gone" });
lane.lendCodexLogin(${JSON.stringify(home)}, t, ${JSON.stringify(root)});
process.exit(0);
`,
	);
	const r = Bun.spawnSync([process.execPath, script], { cwd: base });
	if (r.exitCode !== 0) throw new Error(r.stderr.toString());
}

/** `folder` moved away, with a link left at its name; gives the link. */
function linkAway(folder: string): string {
	const link = at(folder);
	const to = join(base, "elsewhere", folder);
	mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
	mkdirSync(link, { recursive: true, mode: 0o700 });
	renameSync(link, to);
	symlinkSync(to, link);
	return link;
}

/** What the fix of a link asks: the real folder where the link was. */
function unlinkBack(folder: string): void {
	unlinkSync(at(folder));
	renameSync(join(base, "elsewhere", folder), at(folder));
}

async function status(): Promise<{ code: number; said: string }> {
	const printed: string[] = [];
	const code = await runAgentsCommand(["status", "codex"], {
		home,
		env: { HOME: base },
		out: (line) => printed.push(line),
		err: (line) => printed.push(line),
		isTerminal: () => false,
		confirm: async () => false,
		findBinary: () => null,
		version: async () => null,
		run: async () => 1,
		capture: async () => ({ exitCode: 1, stdout: "", stderr: "" }),
	});
	return { code, said: printed.join("\n") };
}

const refusal = (take: () => unknown): CodexLoginBusyError => {
	try {
		take();
	} catch (err) {
		if (err instanceof CodexLoginBusyError) return err;
		throw err;
	}
	throw new Error("the claim was not refused");
};

const claim = () => claimCodexLogin(home, { what: "task", runId: "next" });

/** What any earlier use of the lane leaves: its lock file. */
const primeLock = () =>
	releaseCodexLogin(home, acquireCodexLogin(home, { what: "task" }));
const lock = () => laneLock(home);
/** What the fix of a bad lock file asks. */
const aside = () => renameSync(lock(), `${lock()}.aside`);

interface Case {
	break: () => void;
	/** What the fix has to name. */
	names: () => string;
	/** Only what the fix says. */
	repair: () => void;
	why: "record" | "link" | "files";
}

const CASES: [string, Case][] = [
	[
		"after a dead holder, the stored login's folder is gone",
		{
			why: "files",
			break: () => {
				dieHolding();
				rmSync(at("agents/codex/login"), { recursive: true });
			},
			names: () => at("agents/codex/login"),
			repair: () => mkdirSync(at("agents/codex/login"), { mode: 0o700 }),
		},
	],
	[
		"after a dead holder, the lent folder cannot be looked into",
		{
			why: "files",
			break: () => {
				dieHolding();
				chmodSync(lentDir(), 0o000);
			},
			names: lentDir,
			repair: () => chmodSync(lentDir(), 0o700),
		},
	],
	[
		"after a dead holder, a link stands where the login is stored",
		{
			why: "link",
			break: () => {
				dieHolding();
				linkAway("agents/codex/login");
			},
			names: () => `the link ${at("agents/codex/login")}`,
			repair: () => unlinkBack("agents/codex/login"),
		},
	],
	[
		"after a dead holder, the agents folder was moved and linked",
		{
			why: "link",
			break: () => {
				dieHolding();
				linkAway("agents");
			},
			names: () => `the link ${at("agents")}`,
			repair: () => unlinkBack("agents"),
		},
	],
	[
		"with no loan, a link stands where the login is stored",
		{
			why: "link",
			break: () => void linkAway("agents/codex/login"),
			names: () => `the link ${at("agents/codex/login")}`,
			repair: () => unlinkBack("agents/codex/login"),
		},
	],
	[
		"with no loan, the folder lending happens in is a link",
		{
			why: "link",
			break: () => void linkAway("agents/codex/checkout"),
			names: () => `the link ${at("agents/codex/checkout")}`,
			repair: () => unlinkBack("agents/codex/checkout"),
		},
	],
	[
		"with no loan, the agents folder is a link",
		{
			why: "link",
			break: () => void linkAway("agents"),
			names: () => `the link ${at("agents")}`,
			repair: () => unlinkBack("agents"),
		},
	],
	[
		"a file stands where the folder of the records goes",
		{
			why: "files",
			break: () => {
				rmSync(at("agents-state"), { recursive: true, force: true });
				writeFileSync(at("agents-state"), "in the way\n");
			},
			names: () => at("agents-state"),
			repair: () => rmSync(at("agents-state")),
		},
	],
	[
		"links that go round stand where the folder of the records goes",
		{
			why: "files",
			break: () => {
				rmSync(at("agents-state"), { recursive: true, force: true });
				symlinkSync(at("agents-state"), at("agents-state"));
			},
			names: () => at("agents-state"),
			repair: () => unlinkSync(at("agents-state")),
		},
	],
	[
		"the folder of the records cannot be written",
		{
			why: "files",
			break: () => {
				mkdirSync(at("agents-state/fleet"), { recursive: true });
				chmodSync(at("agents-state/fleet"), 0o500);
			},
			names: () => at("agents-state/fleet"),
			repair: () => chmodSync(at("agents-state/fleet"), 0o700),
		},
	],
	[
		"the lane's lock file cannot be read",
		{
			why: "files",
			break: () => {
				primeLock();
				chmodSync(lock(), 0o000);
			},
			names: lock,
			repair: aside,
		},
	],
	[
		"a folder stands where the lane's lock file goes",
		{
			why: "files",
			break: () => {
				mkdirSync(lock(), { recursive: true });
			},
			names: lock,
			repair: aside,
		},
	],
	[
		"the lane's lock file is not a database",
		{
			why: "files",
			break: () => {
				primeLock();
				writeFileSync(lock(), "x".repeat(4096));
			},
			names: lock,
			repair: aside,
		},
	],
	[
		"the lane's lock file is a link to nowhere",
		{
			why: "files",
			break: () => {
				mkdirSync(dirname(lock()), { recursive: true });
				symlinkSync(join(base, "nowhere/lock.db"), lock());
			},
			names: lock,
			repair: aside,
		},
	],
	[
		"after a dead holder, the lane's lock file is not a database",
		{
			why: "files",
			break: () => {
				dieHolding();
				writeFileSync(lock(), "x".repeat(4096));
			},
			names: lock,
			repair: aside,
		},
	],
	[
		"the record cannot be read",
		{
			why: "record",
			break: () => {
				mkdirSync(dirname(record()), { recursive: true });
				writeFileSync(record(), "{half", { mode: 0o600 });
			},
			names: record,
			repair: () => rmSync(record()),
		},
	],
];

describe.each(CASES)("%s", (_, c) => {
	test("the claim is refused with the reason, and so is every launch", () => {
		c.break();
		const refused = refusal(claim);
		expect(refused.wait.holder).toBe("record");
		expect(codexLaneBlocked(refused.says)).toBe(true);
		expect(refused.fix).toContain(c.names());
		// The desk ends its sentence after the fix: it brings no stop of its own.
		expect(refused.fix).not.toEndWith(".");
		// The repair these are given is moving the lock aside, so the fix has to
		// ask for that.
		if (c.repair === aside) {
			expect(refused.fix).toContain(`move ${lock()} out of the way`);
		}
		// With a sound record, nothing may send the owner to delete it, or to
		// sign in again: the login may be out on loan.
		if (c.why !== "record") {
			expect(refused.fix).not.toMatch(/delete|sign in|agents login/i);
		}
		// A look says the same to whoever is told to wait.
		expect(codexHeld(home)?.fix).toBe(refused.fix);
		for (const look of [
			() => assertLoginUsable(home, "codex"),
			() => assertLoginFree(home, "codex", "next"),
		]) {
			let thrown: unknown;
			try {
				look();
			} catch (err) {
				thrown = err;
			}
			expect(thrown).toMatchObject({
				code: "codex_login_busy",
				fix: refused.fix,
			});
		}
		const lane = new CodexLane({ mfwHome: home, ledger: undefined as never });
		const route = { type: "codex-cli", endpoint: false };
		for (const who of ["task", "agent", "brain"] as const) {
			expect(lane.waitReason(route, who)).toBe(refused.says);
		}
		expect(lane.claim(route, "task", "next", "desk")).toBe(refused.says);
		expect(lane.claimReview(route, "next-review", "desk")?.holder).toBe(
			"record",
		);
		// No refusal reads as something that ends by itself.
		const { text } = refusalFix("codex_login_busy", [refused.says]);
		expect(text).not.toContain("Nothing to change");
		expect(text).not.toContain("API key");
		expect(text).toContain("mfw agents status codex");
	});

	test("the desk has its note, status fails with the fix, and the fix ends it", async () => {
		c.break();
		const { fix, says } = refusal(claim);
		const problem = codexRecordProblem(home);
		expect(problem).toMatchObject({ why: c.why, says, fix });
		expect(codexHeld(home)).toMatchObject({ holder: "record", says });
		// The note's age is not the age of the last look.
		await Bun.sleep(20);
		recoverCodexCheckout(home);
		expect(codexRecordProblem(home)?.since).toBe(problem?.since as number);
		expect(checkFleetLogin(home, "codex")).toMatchObject({
			state: "unsafe",
			detail: expect.stringContaining(says),
			fix,
		});
		const broken = await status();
		expect(broken.code).toBe(1);
		expect(broken.said).toContain(`Fix: ${fix}`);
		// Short enough to be read: with a home of the usual length, well under
		// what a note takes whole.
		expect(
			fix.replaceAll(home, "/data/u/.local/share/mfw").length,
		).toBeLessThan(700);

		c.repair();
		expect(codexRecordProblem(home)).toBeNull();
		expect(codexHeld(home)).toBeNull();
		claim();
		expect(readCodexHold(home)?.runId).toBe("next");
	});

	test("status alone finds it, with nothing asked of the lane before", async () => {
		c.break();
		const broken = await status();
		expect(broken.code).toBe(1);
		expect(broken.said).toContain(c.names());
		c.repair();
		const mended = await status();
		expect(mended.said).not.toContain(c.names());
		expect(codexRecordProblem(home)).toBeNull();
	});
});

// Looking at the lane cannot find these, so no note and no status could stand
// behind a wait: each is a failure, which whoever launches counts as one.
describe("a failure that looking at the lane cannot find", () => {
	const failure = (take: () => unknown): Error & { fix?: string } => {
		try {
			take();
		} catch (err) {
			return err as Error;
		}
		throw new Error("nothing failed");
	};
	const sound = (said: Error & { fix?: string }) => {
		expect(said).not.toBeInstanceOf(CodexLoginBusyError);
		expect(said.message).not.toMatch(/delete|sign in|agents login/i);
	};
	const codexTask = { type: "codex-cli", endpoint: false };

	test("a lock held past its wait: no wait is claimed, and the failure names the file", async () => {
		primeLock();
		const holder = await holdLaneLock(home, base);
		try {
			const failed = failure(claim);
			sound(failed);
			expect(failed.message).toContain("SQLITE_BUSY");
			expect(failed.message).toContain(lock());
			// A held lock is never one to move out of the way.
			expect(failed.message).not.toContain("out of the way");
			// A look waits for no lock, and calls a busy one no fault.
			expect(codexRecordProblem(home)).toBeNull();
			expect(codexHeld(home)).toBeNull();
			const lane = new CodexLane({ mfwHome: home, ledger: undefined as never });
			expect(lane.waitReason(codexTask, "brain")).toBeNull();
			expect(() => lane.claim(codexTask, "task", "next", "desk")).toThrow(
				/SQLITE_BUSY/,
			);
		} finally {
			holder.kill("SIGKILL");
			await holder.exited;
		}
		claim();
	}, 90_000);

	test("with a login to take back and the lock held, status fails and says why", async () => {
		dieHolding();
		const holder = await holdLaneLock(home, base);
		try {
			const broken = await status();
			expect(broken.code).toBe(1);
			expect(broken.said).toContain("SQLITE_BUSY");
			expect(broken.said).toContain(lock());
		} finally {
			holder.kill("SIGKILL");
			await holder.exited;
		}
		expect((await status()).code).toBe(0);
	}, 90_000);

	test("a full disk: the claim fails as a failure that says to make room, and goes through once there is", () => {
		primeLock();
		const full = diskFull(home);
		try {
			const failed = failure(claim);
			sound(failed);
			expect(failed.message).toContain("ENOSPC");
			expect(failed.message).toContain("free space on the disk");
			expect(failed.message).toContain(dirname(lock()));
			// The name of a file half written says nothing to the owner.
			expect(failed.message).not.toMatch(/json\.\d+\./);
			expect(codexRecordProblem(home)).toBeNull();
		} finally {
			full.mockRestore();
		}
		claim();
	});

	test("a full disk as a launch takes the login: the launch is refused as failed, not as waiting", () => {
		const launch = {
			mounts: {
				cli: "codex" as const,
				root: newRoot(),
				lent: true as const,
				readOnly: [],
				private: [],
			},
			dir: join(base, "launch"),
			mfwHome: home,
		};
		const full = diskFull(home);
		try {
			const failed = failure(() =>
				lendFleetLogin(launch, { what: "task", runId: "r1" }),
			) as Error & { code?: string; fix: string };
			expect(failed.code).toBe("codex_lane_failed");
			expect(failed.fix).toContain("ENOSPC");
			expect(failed.fix).not.toMatch(/delete|sign in|agents login/i);
		} finally {
			full.mockRestore();
		}
		expect(existsSync(fakeLoginPath(home, "codex"))).toBe(true);
	});
});

// The daemon holds the login itself while a review runs, and outlives it.
describe("a release that fails, by a holder that lives on", () => {
	test("is not a holder that has it: the next claim says what stops it, until that is put right", async () => {
		const ticket = acquireCodexLogin(home, { what: "reviewer", runId: "r1" });
		lendCodexLogin(home, ticket, newRoot());
		chmodSync(lentDir(), 0o000);
		expect(() => releaseCodexLogin(home, ticket)).toThrow(/EACCES/);
		const refused = refusal(claim);
		expect(refused.says).not.toContain("has it");
		expect(codexRecordProblem(home)).toMatchObject({ why: "files" });
		expect(refused.fix).toContain(lentDir());
		expect(JSON.parse(readFileSync(record(), "utf8")).released).toBe(true);
		expect((await status()).code).toBe(1);

		chmodSync(lentDir(), 0o700);
		expect(codexRecordProblem(home)).toBeNull();
		expect(readCodexHold(home)).toBeNull();
		expect(existsSync(fakeLoginPath(home, "codex"))).toBe(true);
	});
});

describe("a link where a release moves the login", () => {
	test("is named, and the record is not blamed", () => {
		const ticket = acquireCodexLogin(home, { what: "task", runId: "r1" });
		lendCodexLogin(home, ticket, newRoot());
		const link = linkAway("agents/codex/login");
		const said = releaseCodexLogin(home, ticket).join("\n");
		expect(said).toContain(`the link ${link}`);
		expect(said).toContain("The login stays where this run had it");
		expect(said).not.toContain("record");
		expect(existsSync(join(lentDir(), "root/auth.json"))).toBe(true);
		unlinkBack("agents/codex/login");
		expect(recoverCodexCheckout(home)).toEqual([]);
		expect(existsSync(fakeLoginPath(home, "codex"))).toBe(true);
		expect(codexRecordProblem(home)).toBeNull();
	});

	// The refusal is printed in a run's log and a terminal: what the owner's
	// folders are called is data there too.
	test("a refusal at lending shows a folder's name cleaned", () => {
		home = join(base, "mfw\u202e-hidden");
		mkdirSync(home, { mode: 0o700 });
		seedFleetLogin(home, "codex");
		linkAway("agents/codex/login");
		const waiting: Parameters<typeof lendFleetLogin>[0] = {
			mounts: {
				cli: "codex",
				root: newRoot(),
				lent: true,
				readOnly: [],
				private: [],
			},
			dir: join(base, "launch"),
			mfwHome: home,
		};
		let thrown: unknown;
		try {
			lendFleetLogin(waiting, { what: "task", runId: "r1" });
		} catch (err) {
			thrown = err;
		}
		const { message, fix } = thrown as Error & { fix: string };
		expect(message).toContain("a link stands on the way");
		expect(fix).toContain("-hidden");
		for (const printed of [message, fix]) {
			expect(printed).not.toContain("\u202e");
		}
		// A refusal that is a failure carries the folder's name in both texts.
		unlinkBack("agents/codex/login");
		releaseCodexLogin(home, waiting.ticket as { id: string });
		const full = diskFull(home);
		try {
			lendFleetLogin(
				{
					mounts: {
						cli: "codex",
						root: newRoot(),
						lent: true,
						readOnly: [],
						private: [],
					},
					dir: join(base, "launch"),
					mfwHome: home,
				},
				{ what: "task", runId: "r1" },
			);
		} catch (err) {
			thrown = err;
		} finally {
			full.mockRestore();
		}
		const failed = thrown as Error & { code: string; fix: string };
		expect(failed.code).toBe("codex_lane_failed");
		for (const printed of [failed.message, failed.fix]) {
			expect(printed).toContain("-hidden");
			expect(printed).not.toContain("\u202e");
		}
	});

	test("refuses a launch that got as far as lending, with the same", () => {
		const link = linkAway("agents/codex/login");
		const launch = {
			mounts: {
				cli: "codex" as const,
				root: newRoot(),
				lent: true as const,
				readOnly: [],
				private: [],
			},
			dir: join(base, "launch"),
			mfwHome: home,
		};
		let thrown: unknown;
		try {
			lendFleetLogin(launch, { what: "task", runId: "r1" });
		} catch (err) {
			thrown = err;
		}
		expect(thrown).toMatchObject({ code: "codex_login_busy" });
		const { message, fix } = thrown as Error & { fix: string };
		expect(fix).toContain(`the link ${link}`);
		expect(message).not.toContain("record");
	});
});

// A machine that only ever signed claude in has nothing of codex to move, so
// a link there is no reason for a note about codex.
describe("with no codex login and no loan", () => {
	test("a link where lending would work says nothing", async () => {
		rmSync(at("agents/codex"), { recursive: true });
		linkAway("agents");
		expect(codexRecordProblem(home)).toBeNull();
		expect(codexHeld(home)).toBeNull();
		expect(checkFleetLogin(home, "codex")).toMatchObject({ state: "absent" });
		expect((await status()).said).not.toContain("the link ");
	});
});

// An API key is never lent, so no folder lending uses can be in its way.
describe("a login that is never lent", () => {
	test("a link where lending would work refuses nothing", async () => {
		writeCodexLoginKind(home, "api-key");
		linkAway("agents/codex/checkout");
		expect(codexRecordProblem(home)).toBeNull();
		expect(() => assertLoginUsable(home, "codex")).not.toThrow();
		expect((await status()).said).not.toContain("the link ");
	});
});
