/**
 * The lane that is the Codex login itself: one file, one holder, across
 * processes and restarts. Stand-in processes and made-up content only.
 */
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	setDefaultTimeout,
	test,
} from "bun:test";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { CodexLane } from "../src/codex-lane.ts";
import {
	acquireCodexLogin,
	CODEX_CLAIM_MS,
	CODEX_RESERVATION_MS,
	CodexLoginBusyError,
	claimCodexLogin,
	codexRecordProblem,
	codexTaskWait,
	lendCodexLogin,
	readCodexHold,
	readCodexNotice,
	recoverCodexCheckout,
	releaseCodexClaim,
	releaseCodexLogin,
	reserveCodexLogin,
} from "../src/containment/codex-checkout.ts";
import {
	assertLoginFree,
	assertLoginUsable,
	checkFleetLogin,
	fleetLoginDir,
	readQuarantine,
} from "../src/containment/fleet-config.ts";
import { fakeLoginPath, seedFleetLogin } from "./support/fleet-login.ts";
import { liveGate } from "./support/live-gate.ts";

// Every loan here is a dozen or more writes made durable one at a time (fsync),
// and on a busy disk a single one can take hundreds of milliseconds: more, all
// told, than the five seconds a test is given unless it says otherwise.
setDefaultTimeout(30_000);

const FIXTURES = resolve(import.meta.dir, "../../../.work/live-sandbox");
const MODULE = resolve(import.meta.dir, "../src/containment/codex-checkout.ts");

let base: string;
let home: string;
beforeEach(() => {
	mkdirSync(FIXTURES, { recursive: true });
	base = realpathSync(mkdtempSync(join(FIXTURES, "lane-")));
	home = join(base, "mfw");
	mkdirSync(home, { mode: 0o700 });
	seedFleetLogin(home, "codex");
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const stored = () => fakeLoginPath(home, "codex");
const newRoot = (id = "11111111-1111-4111-8111-111111111111") => {
	const root = join(home, "agents/codex/checkout", id, "root");
	mkdirSync(root, { recursive: true, mode: 0o700 });
	return root;
};
const record = () => join(home, "agents-state/fleet/codex.checkout.json");

/**
 * Another process runs `body` with the lane's functions and then exits, as a
 * launcher or daemon that dies without giving anything back.
 */
function inOtherProcess(body: string): string {
	const script = join(base, `other-${Math.random().toString(36).slice(2)}.ts`);
	writeFileSync(
		script,
		`import * as lane from ${JSON.stringify(MODULE)};
const home = ${JSON.stringify(home)};
${body}
`,
	);
	const r = Bun.spawnSync([process.execPath, script], { cwd: base });
	if (r.exitCode !== 0) throw new Error(r.stderr.toString());
	return r.stdout.toString();
}

const dieHolding = (root: string, after = "") =>
	inOtherProcess(`const t = lane.acquireCodexLogin(home, { what: "task", runId: "gone" });
lane.lendCodexLogin(home, t, ${JSON.stringify(root)});
${after}
process.exit(0);`);

describe("lending moves the one file", () => {
	test("by name: the same inode goes out and comes back, never copied", () => {
		const ino = statSync(stored()).ino;
		const ticket = acquireCodexLogin(home, { what: "task", runId: "r1" });
		const root = newRoot();
		lendCodexLogin(home, ticket, root);
		expect(existsSync(stored())).toBe(false);
		expect(statSync(join(root, "auth.json")).ino).toBe(ino);
		expect(readCodexHold(home)).toMatchObject({
			what: "task",
			words: "a task run",
			runId: "r1",
			alive: true,
		});
		expect(releaseCodexLogin(home, ticket)).toEqual([]);
		expect(statSync(stored()).ino).toBe(ino);
		expect(existsSync(dirname(root))).toBe(false);
		expect(readCodexHold(home)).toBeNull();
		expect(readCodexNotice(home)).toBeNull();
	});

	test("only into the checkout area, and only with the lane", () => {
		const ticket = acquireCodexLogin(home, { what: "task" });
		const elsewhere = join(base, "root");
		mkdirSync(elsewhere);
		expect(() => lendCodexLogin(home, ticket, elsewhere)).toThrow(
			/checkout area/,
		);
		expect(() => lendCodexLogin(home, { id: "other" }, newRoot())).toThrow(
			/not yours/,
		);
		expect(lstatSync(stored()).isFile()).toBe(true);
		releaseCodexLogin(home, ticket);
	});

	test.each([
		"task",
		"repair",
		"brain",
		"reviewer",
		"agent",
		"login",
		"migrate",
		"refresh",
	] as const)("while one holds it, %s is refused, in this process or another", (what) => {
		const ticket = acquireCodexLogin(home, { what: "task" });
		expect(() => acquireCodexLogin(home, { what })).toThrow(
			CodexLoginBusyError,
		);
		expect(
			inOtherProcess(`try { lane.acquireCodexLogin(home, { what: ${JSON.stringify(what)} }); console.log("got it"); }
catch (e) { console.log(e.name); }`),
		).toBe("CodexLoginBusyError\n");
		releaseCodexLogin(home, ticket);
	});

	test("of many processes asking at once, exactly one gets it", async () => {
		const script = join(base, "race.ts");
		writeFileSync(
			script,
			`import * as lane from ${JSON.stringify(MODULE)};
const go = Number(process.argv[2]);
while (Date.now() < go) {}
try { lane.acquireCodexLogin(${JSON.stringify(home)}, { what: "task" }); console.log("got"); await Bun.sleep(1500); }
catch (e) { console.log(e.name); }
`,
		);
		const go = String(Date.now() + 1000);
		const all = Array.from({ length: 8 }, () =>
			Bun.spawn([process.execPath, script, go], { stdout: "pipe" }),
		);
		const said = await Promise.all(
			all.map(async (p) => (await new Response(p.stdout).text()).trim()),
		);
		expect(said.filter((s) => s === "got")).toHaveLength(1);
		expect(said.filter((s) => s === "CodexLoginBusyError")).toHaveLength(7);
	}, 30_000);
});

/**
 * What can be said of a returned login without reading it. It is a hint: a
 * genuine refresh changes the same things.
 */
describe("the hint that a returned login changed", () => {
	/** Lend it, let `meddle` at the lent file, and take it back. */
	const lent = (meddle: (file: string) => void) => {
		const ticket = acquireCodexLogin(home, { what: "task", runId: "r1" });
		const root = newRoot();
		lendCodexLogin(home, ticket, root);
		// Past the filesystem's timestamp step, as any real run is.
		Bun.sleepSync(30);
		meddle(join(root, "auth.json"));
		return releaseCodexLogin(home, ticket).join("\n");
	};

	test("nothing is hinted of a file nobody touched, though mfw moved it", () => {
		expect(lent(() => {})).toBe("");
		expect(lent((file) => readFileSync(file))).toBe("");
		expect(readCodexNotice(home)).toBeNull();
	});

	/** The times of `from`, to the nanosecond, put on `to`, as a run can. */
	const copyTimes = (from: string, to: string) => {
		expect(Bun.spawnSync(["touch", "-r", from, to]).exitCode).toBe(0);
	};

	test.each([
		[
			"overwritten in place, its size and modification time kept",
			(file: string) => {
				const size = statSync(file).size;
				copyTimes(file, `${file}.then`);
				writeFileSync(file, "x".repeat(size));
				copyTimes(`${file}.then`, file);
			},
		],
		[
			"replaced by rename, as a refresh saves it",
			(file: string) => {
				const size = statSync(file).size;
				writeFileSync(`${file}.new`, "x".repeat(size), { mode: 0o600 });
				copyTimes(file, `${file}.new`);
				renameSync(`${file}.new`, file);
			},
		],
		[
			"only touched: nothing in it need have changed",
			(file: string) => chmodSync(file, 0o600),
		],
	])("%s", (_what, meddle) => {
		const said = lent(meddle);
		expect(said).toContain(
			"a hint, not proof: the codex login file changed while a task run (run r1) had it",
		);
		expect(said).toContain("A token refresh by codex looks the same");
		expect(said).not.toMatch(/detect|was rewritten/i);
		expect(readCodexNotice(home)?.text).toBe(said);
	});
});

describe("a restart repairs whatever a dead holder left", () => {
	test("died after the move: the login comes back at the next look", () => {
		const root = newRoot();
		dieHolding(
			root,
			`require("node:fs").writeFileSync(${JSON.stringify(join(root, "auth.json"))}, "rewritten\\n");`,
		);
		// The record outlives the process, so the lane does too.
		expect(readCodexHold(home)).toMatchObject({ alive: false, runId: "gone" });
		expect(checkFleetLogin(home, "codex").state).toBe("ready");
		const lines = recoverCodexCheckout(home);
		expect(lines.join("\n")).toContain(
			"the codex login file changed while a task run",
		);
		expect(readFileSync(stored(), "utf8")).toBe("rewritten\n");
		expect(readCodexHold(home)).toBeNull();
		expect(existsSync(dirname(root))).toBe(false);
	});

	test("the next acquire recovers by itself", () => {
		dieHolding(newRoot());
		const ticket = acquireCodexLogin(home, { what: "brain" });
		expect(lstatSync(stored()).isFile()).toBe(true);
		releaseCodexLogin(home, ticket);
	});

	test("died between the record and the move: nothing was lost", () => {
		inOtherProcess(
			`lane.acquireCodexLogin(home, { what: "task" }); process.exit(0);`,
		);
		// The record as `lendCodexLogin` writes it before it moves the file.
		const r = JSON.parse(readFileSync(record(), "utf8"));
		writeFileSync(record(), JSON.stringify({ ...r, root: newRoot() }));
		expect(recoverCodexCheckout(home)).toEqual([]);
		expect(lstatSync(stored()).isFile()).toBe(true);
		expect(existsSync(record())).toBe(false);
	});

	test("died after the return, before the record went: nothing changes", () => {
		const root = newRoot();
		dieHolding(
			root,
			`require("node:fs").renameSync(${JSON.stringify(join(root, "auth.json"))}, ${JSON.stringify(fakeLoginPath(home, "codex"))});`,
		);
		expect(recoverCodexCheckout(home)).toEqual([]);
		expect(readdirSync(fleetLoginDir(home, "codex"))).toEqual(["auth.json"]);
		expect(existsSync(record())).toBe(false);
	});

	test("two copies are never kept: the stored one stays, the other is set aside and reported", () => {
		const root = newRoot();
		dieHolding(root);
		writeFileSync(stored(), "put there by hand\n", { mode: 0o600 });
		expect(recoverCodexCheckout(home).join("\n")).toContain("a second copy");
		expect(readFileSync(stored(), "utf8")).toBe("put there by hand\n");
		expect(existsSync(join(root, "auth.json"))).toBe(false);
		const aside = join(home, "agents/codex/set-aside");
		expect(readdirSync(aside)).toHaveLength(1);
		expect(readQuarantine(home, "codex")).toHaveLength(1);
	});

	test("a record that cannot be read stops everything and says how to fix it", () => {
		const root = newRoot();
		dieHolding(root);
		writeFileSync(record(), "{half");
		expect(() => acquireCodexLogin(home, { what: "task" })).toThrow(
			/cannot be given out: mfw cannot read its record/,
		);
		expect(recoverCodexCheckout(home)).toEqual([]);
		expect(existsSync(join(root, "auth.json"))).toBe(true);
		expect(readFileSync(record(), "utf8")).toBe("{half");
		const fix = codexRecordProblem(home)?.fix;
		expect(fix).toContain(`delete ${record()}`);
		expect(fix).toContain("mfw agents login codex");
	});

	test("work waits for it as for a holder, and a launch and status say the fix", () => {
		dieHolding(newRoot());
		writeFileSync(record(), "{half");
		const lane = new CodexLane({ mfwHome: home, ledger: undefined as never });
		const route = { type: "codex-cli", endpoint: false };
		for (const who of ["task", "agent", "brain"] as const)
			expect(lane.waitReason(route, who)).toContain("cannot read its record");
		expect(lane.holder()?.what).toBe("record");
		expect(lane.claim(route, "task", "01T", "desk")).toContain(
			"cannot read its record",
		);
		expect(lane.claimReview(route, "review-1", "desk")?.holder).toBe("record");
		const fix = codexRecordProblem(home)?.fix as string;
		// What a status or the doctor shows.
		expect(checkFleetLogin(home, "codex")).toMatchObject({
			state: "unsafe",
			detail: expect.stringContaining("cannot read its record"),
			fix,
		});
		// What a launch is refused with: a wait, not a missing login.
		for (const look of [
			() => assertLoginUsable(home, "codex"),
			() => assertLoginFree(home, "codex", "01T"),
		]) {
			let thrown: unknown;
			try {
				look();
			} catch (err) {
				thrown = err;
			}
			expect(thrown).toMatchObject({ code: "codex_login_busy", fix });
		}
	});
});

// An upgrade finds whatever the mfw before it left. Every format an earlier
// one wrote is believed, with the lent dir spelled as its launcher had the
// home (resolved), while this mfw may reach the home through a link.
describe("a record an earlier mfw wrote", () => {
	/** A dead holder's loan, then the record rewritten as `old` had it. */
	const left = (old: (r: Record<string, never>) => unknown) => {
		const root = newRoot();
		dieHolding(root);
		const written = JSON.parse(readFileSync(record(), "utf8"));
		writeFileSync(record(), JSON.stringify(old(written)), { mode: 0o600 });
		const link = join(base, "mfw-link");
		symlinkSync(home, link);
		return { root, link };
	};
	/** The first format: three marks of the file, and no change time. */
	const firstFormat = (r: Record<string, never>) => {
		const { ino, size, mtimeMs } = r.lent as unknown as Record<string, number>;
		return { ...(r as object), lent: { ino, mtimeMs, size } };
	};

	test.each<[string, (r: Record<string, never>) => unknown]>([
		["the first format, with no change time", firstFormat],
		["the format with every mark", (r) => r],
		[
			"one given up by its holder",
			(r) => ({ ...(r as object), released: true }),
		],
		[
			"one left before the lent file was looked at",
			(r) => ({ ...(r as object), lent: null }),
		],
	])("%s: believed, and the login comes back with no hint", (_, old) => {
		const ino = statSync(join(home, "agents/codex/login/auth.json")).ino;
		const { link } = left(old);
		expect(codexRecordProblem(link)).toBeNull();
		expect(recoverCodexCheckout(link)).toEqual([]);
		expect(statSync(stored()).ino).toBe(ino);
		expect(readCodexNotice(link)).toBeNull();
	});

	test("the first format still gives the hint when the file did change", () => {
		const { root, link } = left(firstFormat);
		writeFileSync(join(root, "auth.json"), "rewritten, and longer\n");
		expect(recoverCodexCheckout(link).join("\n")).toContain(
			"a hint, not proof",
		);
	});

	test("an earlier mfw's claim is believed", () => {
		inOtherProcess(
			`lane.claimCodexLogin(home, { what: "task", runId: "r-claim" }); process.exit(0);`,
		);
		const link = join(base, "mfw-link");
		symlinkSync(home, link);
		expect(codexRecordProblem(link)).toBeNull();
		expect(readCodexHold(link)).toMatchObject({
			claimed: true,
			runId: "r-claim",
		});
	});
});

/**
 * The sandbox owns its config dir and everything it makes there, so it can
 * leave modes behind that stop the host from looking or from tidying. Neither
 * may cost the login or hold the lane.
 */
describe("modes a run leaves in the lent dir", () => {
	const lend = () => {
		const ticket = acquireCodexLogin(home, { what: "task", runId: "r1" });
		const root = newRoot();
		lendCodexLogin(home, ticket, root);
		return { ticket, root };
	};

	/** A tree the owner cannot delete until its modes are put back. */
	const lockedTree = (root: string) => {
		mkdirSync(join(root, "x/y"), { recursive: true });
		writeFileSync(join(root, "x/y/f"), "");
		chmodSync(join(root, "x/y"), 0o000);
		chmodSync(join(root, "x"), 0o500);
	};

	test("a tree it locked is still removed, and the lane is freed", () => {
		const ino = statSync(stored()).ino;
		const { ticket, root } = lend();
		lockedTree(root);
		expect(releaseCodexLogin(home, ticket)).toEqual([]);
		expect(statSync(stored()).ino).toBe(ino);
		expect(readCodexHold(home)).toBeNull();
		expect(existsSync(dirname(root))).toBe(false);
	});

	test.each([
		0o000, 0o100, 0o400, 0o500,
	])("its config dir at mode %o: the login still comes back", (mode) => {
		const ino = statSync(stored()).ino;
		const { ticket, root } = lend();
		chmodSync(root, mode);
		releaseCodexLogin(home, ticket);
		expect(statSync(stored()).ino).toBe(ino);
		expect(readCodexHold(home)).toBeNull();
		const next = acquireCodexLogin(home, { what: "brain" });
		releaseCodexLogin(home, next);
	});

	test("a link to a directory outside is removed, and its target left alone", () => {
		const outside = join(base, "outside");
		mkdirSync(outside);
		writeFileSync(join(outside, "keep"), "k\n");
		chmodSync(outside, 0o500);
		const { ticket, root } = lend();
		lockedTree(root);
		symlinkSync(outside, join(root, "out"));
		releaseCodexLogin(home, ticket);
		expect(readFileSync(join(outside, "keep"), "utf8")).toBe("k\n");
		expect(statSync(outside).mode & 0o7777).toBe(0o500);
		expect(readCodexHold(home)).toBeNull();
		chmodSync(outside, 0o700);
	});

	test("a locked directory left as auth.json is set aside, and holds nothing", () => {
		const { ticket, root } = lend();
		rmSync(join(root, "auth.json"));
		mkdirSync(join(root, "auth.json/inner"), { recursive: true });
		chmodSync(join(root, "auth.json"), 0o000);
		expect(releaseCodexLogin(home, ticket).join("\n")).toContain("set aside");
		expect(readQuarantine(home, "codex")).toHaveLength(1);
		expect(readCodexHold(home)).toBeNull();
		expect(existsSync(stored())).toBe(false);
		const aside = join(home, "agents/codex/set-aside");
		const kept = join(aside, readdirSync(aside)[0] as string, "auth.json");
		expect(lstatSync(kept).isDirectory()).toBe(true);
		chmodSync(kept, 0o700);
	});

	test("the block is on record before the bad entry moves, so dying between the two cannot lose it", () => {
		const { ticket, root } = lend();
		rmSync(join(root, "auth.json"));
		symlinkSync("/nonexistent", join(root, "auth.json"));
		// The move fails, which stands for the daemon dying right at it.
		const id = JSON.parse(
			readFileSync(
				join(home, "agents-state/fleet/codex.checkout.json"),
				"utf8",
			),
		).id as string;
		const aside = join(home, "agents/codex/set-aside", id);
		mkdirSync(join(aside, "auth.json/in-the-way"), { recursive: true });
		expect(() => releaseCodexLogin(home, ticket)).toThrow();
		expect(readQuarantine(home, "codex")).toHaveLength(1);
		expect(readCodexHold(home)).not.toBeNull();
		// The next look, with the way clear, finishes it: one block, not two.
		rmSync(aside, { recursive: true });
		expect(releaseCodexLogin(home, ticket).join("\n")).toContain("set aside");
		expect(readQuarantine(home, "codex")).toHaveLength(1);
		expect(lstatSync(join(aside, "auth.json")).isSymbolicLink()).toBe(true);
		expect(readCodexHold(home)).toBeNull();
	});

	test("a login the host cannot look at is never taken for a lost one", () => {
		const ticket = acquireCodexLogin(home, { what: "task" });
		const root = newRoot();
		lendCodexLogin(home, ticket, root);
		// Not something a run can do: the dir above the mount is the host's.
		chmodSync(dirname(root), 0o000);
		try {
			expect(() => releaseCodexLogin(home, ticket)).toThrow(/EACCES/);
			expect(readCodexNotice(home)).toBeNull();
			expect(readCodexHold(home)).not.toBeNull();
		} finally {
			chmodSync(dirname(root), 0o700);
		}
		releaseCodexLogin(home, ticket);
		expect(lstatSync(stored()).isFile()).toBe(true);
	});

	test("after a crash too: recovery puts the modes back first", () => {
		const root = newRoot();
		const ino = statSync(stored()).ino;
		dieHolding(
			root,
			`require("node:fs").chmodSync(${JSON.stringify(root)}, 0);`,
		);
		recoverCodexCheckout(home);
		expect(statSync(stored()).ino).toBe(ino);
		expect(readCodexHold(home)).toBeNull();
	});
});

const BWRAP = Bun.which("bwrap");
const SLEEP = Bun.which("sleep");
const skip = liveGate(
	"codex-checkout",
	BWRAP && SLEEP ? null : "no bwrap or sleep",
);

describe.skipIf(skip !== null)("a sandbox that outlives its launcher", () => {
	/** A real sandbox with the lent dir mounted, as a run's is. */
	async function sandboxOn(root: string) {
		const proc = Bun.spawn(
			[
				BWRAP as string,
				"--unshare-all",
				"--unshare-user",
				"--die-with-parent",
				"--ro-bind",
				"/",
				"/",
				"--tmpfs",
				"/tmp",
				"--bind",
				root,
				"/tmp/codex",
				"--proc",
				"/proc",
				"--",
				SLEEP as string,
				"30",
			],
			{ stdout: "ignore", stderr: "pipe" },
		);
		await Bun.sleep(400);
		expect(proc.exitCode).toBeNull();
		return proc;
	}

	test("the login is not moved while any process still has the dir", async () => {
		const root = newRoot();
		dieHolding(root);
		const sandbox = await sandboxOn(root);
		try {
			expect(recoverCodexCheckout(home)).toEqual([]);
			expect(existsSync(stored())).toBe(false);
			expect(() => acquireCodexLogin(home, { what: "task" })).toThrow(
				/left over from a task run/,
			);
		} finally {
			sandbox.kill("SIGKILL");
			await sandbox.exited;
		}
		await Bun.sleep(300);
		recoverCodexCheckout(home);
		expect(lstatSync(stored()).isFile()).toBe(true);
	}, 30_000);

	test("a release kills what is left before it takes the file back", async () => {
		const root = newRoot();
		const ticket = acquireCodexLogin(home, { what: "task" });
		lendCodexLogin(home, ticket, root);
		const sandbox = await sandboxOn(root);
		expect(releaseCodexLogin(home, ticket)).toEqual([]);
		await sandbox.exited;
		expect(sandbox.signalCode ?? sandbox.exitCode).not.toBe(0);
		expect(lstatSync(stored()).isFile()).toBe(true);
	}, 30_000);
});

describe("a release that could not finish", () => {
	/** No process can have this number, so killing it does nothing. */
	const STUCK = 2 ** 22 + 7;

	test("the login comes back at the next look, though the process that held it lives on", () => {
		const ino = statSync(stored()).ino;
		const ticket = acquireCodexLogin(home, { what: "reviewer", runId: "r1" });
		lendCodexLogin(home, ticket, newRoot());
		// The holder is this process, as the daemon is for a review.
		const lines = releaseCodexLogin(home, ticket, () => [STUCK]);
		expect(lines.join("\n")).toContain("the login stays lent");
		expect(lines.join("\n")).toContain("mfw takes it back at its next look");
		expect(existsSync(stored())).toBe(false);
		expect(readCodexHold(home)).toMatchObject({ alive: false });
		// Nothing has the dir any more, which is what the real /proc says.
		recoverCodexCheckout(home);
		expect(statSync(stored()).ino).toBe(ino);
		expect(readCodexHold(home)).toBeNull();
	}, 30_000);
});

describe("waiting without starving", () => {
	test("a waiting consumer keeps the next task back, and lapses by itself", () => {
		expect(codexTaskWait(home)).toBeNull();
		const task = acquireCodexLogin(home, { what: "task" });
		expect(codexTaskWait(home)?.says).toBe("a task run has it");
		reserveCodexLogin(home, "brain");
		releaseCodexLogin(home, task);
		expect(codexTaskWait(home)?.says).toBe(
			"a turn of the lead is waiting for it and goes before the next task",
		);
		expect(
			codexTaskWait(home, Date.now() + CODEX_RESERVATION_MS + 1),
		).toBeNull();
		// The one that waited gets it, and the reservation is spent.
		const brain = acquireCodexLogin(home, { what: "brain" });
		releaseCodexLogin(home, brain);
		expect(codexTaskWait(home)).toBeNull();
	});

	test("a task taking the login does not drop another's reservation", () => {
		reserveCodexLogin(home, "reviewer");
		const task = acquireCodexLogin(home, { what: "task" });
		releaseCodexLogin(home, task);
		expect(codexTaskWait(home)?.says).toBe(
			"a review is waiting for it and goes before the next task",
		);
	});

	test("a dead holder makes nobody wait", () => {
		dieHolding(newRoot());
		expect(codexTaskWait(home)).toBeNull();
	});
});

describe("a run's claim on the lane", () => {
	const claim = (
		runId: string,
		what: "task" | "brain" = "task",
		now?: number,
	) => claimCodexLogin(home, { what, runId }, now);
	const refusedWith = (take: () => unknown): string => {
		try {
			take();
			return "got it";
		} catch (err) {
			if (!(err instanceof CodexLoginBusyError)) throw err;
			return err.says;
		}
	};

	test("moves nothing, and keeps everyone else out until its launcher takes it", () => {
		const ino = statSync(stored()).ino;
		claim("r1");
		expect(statSync(stored()).ino).toBe(ino);
		expect(readCodexHold(home)).toMatchObject({
			words: "a task run",
			runId: "r1",
			claimed: true,
			alive: true,
		});
		for (const other of [
			() => acquireCodexLogin(home, { what: "brain" }),
			() => acquireCodexLogin(home, { what: "login" }),
			() => acquireCodexLogin(home, { what: "task", runId: "r2" }),
			() => claim("r2"),
			() => claim("r2", "brain"),
		]) {
			expect(refusedWith(other)).toBe("a task run has it");
		}
		// The run's launcher is another process.
		const out =
			inOtherProcess(`const t = lane.acquireCodexLogin(home, { what: "task", runId: "r1" });
lane.lendCodexLogin(home, t, ${JSON.stringify(newRoot())});
console.log(JSON.stringify(lane.readCodexHold(home)));
lane.releaseCodexLogin(home, t);`);
		expect(JSON.parse(out)).toMatchObject({ runId: "r1", claimed: false });
		expect(statSync(stored()).ino).toBe(ino);
		expect(readCodexHold(home)).toBeNull();
	});

	test("is renewed by its own run, and dropped by no other", () => {
		const then = Date.now() - CODEX_CLAIM_MS + 1_000;
		claim("r1", "task", then);
		claim("r1");
		releaseCodexClaim(home, "r2");
		expect(readCodexHold(home)?.runId).toBe("r1");
		releaseCodexClaim(home, "r1");
		expect(readCodexHold(home)).toBeNull();
	});

	// Run ids come out of project databases, and a copy carries the original's.
	test("is its desk's: no other desk renews or drops it under the same run id", () => {
		const mine = (desk?: string) =>
			claimCodexLogin(home, {
				what: "task",
				runId: "r1",
				...(desk ? { desk } : {}),
			});
		mine("desk-a");
		const claimed = readCodexHold(home);
		expect(refusedWith(() => mine("desk-b"))).toBe("a task run has it");
		releaseCodexClaim(home, "r1", "desk-b");
		expect(readCodexHold(home)).toEqual(claimed);
		// Its own desk renews it, and so does the launcher, which names no desk:
		// the claim stays the desk's.
		mine("desk-a");
		mine();
		releaseCodexClaim(home, "r1", "desk-b");
		expect(readCodexHold(home)?.runId).toBe("r1");
		releaseCodexClaim(home, "r1", "desk-a");
		expect(readCodexHold(home)).toBeNull();
	});

	test("filed by no desk is its launcher's: no desk drops it, and its launcher does", () => {
		claim("r1");
		releaseCodexClaim(home, "r1", "desk-a");
		expect(readCodexHold(home)?.runId).toBe("r1");
		releaseCodexClaim(home, "r1");
		expect(readCodexHold(home)).toBeNull();
	});

	// What an earlier mfw wrote, while it lasts: whose it is cannot be told.
	test("that states no desk is no desk's to take while it lives", () => {
		claim("r1");
		const claimed = readCodexHold(home);
		expect(
			refusedWith(() =>
				claimCodexLogin(home, { what: "task", runId: "r1", desk: "desk-b" }),
			),
		).toBe("a task run has it");
		expect(readCodexHold(home)).toEqual(claimed);
		// Its launcher states none either, and still takes it.
		releaseCodexLogin(
			home,
			acquireCodexLogin(home, { what: "task", runId: "r1" }),
		);
		// Once it has lapsed, any desk claims.
		claim("r1", "task", Date.now() - CODEX_CLAIM_MS - 1);
		claimCodexLogin(home, { what: "task", runId: "r1", desk: "desk-b" });
		releaseCodexClaim(home, "r1", "desk-b");
		expect(readCodexHold(home)).toBeNull();
	});

	test("becomes its launcher's loan, which names no desk", () => {
		claimCodexLogin(home, { what: "task", runId: "r1", desk: "desk-a" });
		const ticket = acquireCodexLogin(home, { what: "task", runId: "r1" });
		expect(readCodexHold(home)).toMatchObject({ runId: "r1", claimed: false });
		releaseCodexLogin(home, ticket);
	});

	test("a release never takes a loan back", () => {
		const ticket = acquireCodexLogin(home, { what: "task", runId: "r1" });
		releaseCodexClaim(home, "r1");
		expect(readCodexHold(home)?.runId).toBe("r1");
		releaseCodexLogin(home, ticket);
	});

	test("outlives the process that made it, so a restart cannot lose the run its turn", () => {
		inOtherProcess(
			`lane.claimCodexLogin(home, { what: "task", runId: "r1" });`,
		);
		expect(recoverCodexCheckout(home)).toEqual([]);
		const said =
			"a task run claimed it and has not started; if nothing starts it, the claim ends by itself within 5 minutes";
		expect(codexTaskWait(home)?.says).toBe(said);
		expect(refusedWith(() => acquireCodexLogin(home, { what: "login" }))).toBe(
			said,
		);
		claim("r1");
	});

	test("lapses by itself, however it was left", () => {
		claim("r1", "task", Date.now() - CODEX_CLAIM_MS - 1);
		expect(codexTaskWait(home)).toBeNull();
		releaseCodexLogin(home, acquireCodexLogin(home, { what: "login" }));
		expect(readCodexHold(home)).toBeNull();
	});

	test("a task's claim stands back for a consumer that is waiting", () => {
		reserveCodexLogin(home, "brain");
		expect(refusedWith(() => claim("r1"))).toBe(
			"a turn of the lead is waiting for it and goes before the next task",
		);
		claim("turn-1", "brain");
		expect(readCodexHold(home)?.runId).toBe("turn-1");
	});
});
