/**
 * A process that outlives the Codex login's release keeps the lent folder
 * mounted. mfw ends it by itself; while it cannot, everything that waits says
 * who really keeps the login and what the owner can do, and the lead opens no
 * turn it could only abort. A real bwrap sandbox, made-up content only.
 */
import "./support/tmux-test-socket.ts";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { brainSessions, events } from "@mfw/db/schema";
import { CodexLane } from "../src/codex-lane.ts";
import {
	acquireCodexLogin,
	CODEX_CLAIM_MS,
	CODEX_LEFTOVER_GRACE_MS,
	CODEX_STUCK_NOTE_MS,
	CodexLoginBusyError,
	claimCodexLogin,
	codexKills,
	codexStuck,
	codexTaskWait,
	lendCodexLogin,
	readCodexHold,
	recoverCodexCheckout,
	releaseCodexLogin,
	reserveCodexLogin,
} from "../src/containment/codex-checkout.ts";
import { checkFleetLogin } from "../src/containment/fleet-config.ts";
import { collectGlance, type GlanceSource } from "../src/lead/glance.ts";
import { type BrainFixture, brainFixture } from "./support/brain-fixture.ts";
import { diskFull, holdLaneLock, laneLock } from "./support/codex-faults.ts";
import {
	newRoot,
	noSandbox,
	releasedLoan,
	sandboxOn,
	unkillable,
} from "./support/codex-leftover.ts";
import { fakeLoginPath, seedFleetLogin } from "./support/fleet-login.ts";
import { liveGate } from "./support/live-gate.ts";

const FIXTURES = resolve(import.meta.dir, "../../../.work/live-sandbox");
const MODULE = resolve(import.meta.dir, "../src/containment/codex-checkout.ts");
const skip = liveGate("codex-leftover", noSandbox());

describe.skipIf(skip !== null)("what a finished run left behind", () => {
	let base: string;
	let home: string;
	beforeEach(() => {
		mkdirSync(FIXTURES, { recursive: true });
		base = realpathSync(mkdtempSync(join(FIXTURES, "left-")));
		home = join(base, "mfw");
		mkdirSync(home, { mode: 0o700 });
		seedFleetLogin(home, "codex");
	});
	afterEach(() => rmSync(base, { recursive: true, force: true }));

	test("a release that left processes: the next look ends them and takes the login back", async () => {
		const root = releasedLoan(home);
		const sandbox = await sandboxOn(root);
		try {
			const lines = recoverCodexCheckout(home);
			expect(lines.join("\n")).toMatch(/ended processes? [\d, ]+ left over/);
			await sandbox.exited;
			expect(existsSync(fakeLoginPath(home, "codex"))).toBe(true);
			expect(readCodexHold(home)).toBeNull();
		} finally {
			sandbox.kill("SIGKILL");
			await sandbox.exited;
		}
	}, 30_000);

	test("a holder that died: its processes get a while to go, then are ended", async () => {
		const root = newRoot(home);
		const script = join(base, "die.ts");
		writeFileSync(
			script,
			`import * as lane from ${JSON.stringify(MODULE)};
const t = lane.acquireCodexLogin(${JSON.stringify(home)}, { what: "task", runId: "gone" });
lane.lendCodexLogin(${JSON.stringify(home)}, t, ${JSON.stringify(root)});
process.exit(0);
`,
		);
		expect(Bun.spawnSync([process.execPath, script]).exitCode).toBe(0);
		const sandbox = await sandboxOn(root);
		try {
			const first = Date.now();
			expect(recoverCodexCheckout(home, first)).toEqual([]);
			expect(recoverCodexCheckout(home, first + 1_000)).toEqual([]);
			expect(sandbox.exitCode).toBeNull();
			expect(readCodexHold(home)?.leftover.length).toBeGreaterThan(0);
			// Not tried yet, so not said to be beyond ending.
			expect(codexTaskWait(home)?.says).toContain("left over from a task run");
			expect(codexTaskWait(home)?.says).not.toContain("could not end");
			recoverCodexCheckout(home, first + CODEX_LEFTOVER_GRACE_MS + 1);
			await sandbox.exited;
			expect(existsSync(fakeLoginPath(home, "codex"))).toBe(true);
		} finally {
			sandbox.kill("SIGKILL");
			await sandbox.exited;
		}
	}, 30_000);

	// A daemon is itself a holder (a review's): it may be what is found.
	test("a release never signals mfw itself, whatever is said to have the lent dir", () => {
		const root = newRoot(home);
		const ticket = acquireCodexLogin(home, { what: "reviewer", runId: "01R" });
		lendCodexLogin(home, ticket, root);
		// Swallows every SIGKILL, so a release that sends one does no harm here.
		const spy = unkillable();
		try {
			releaseCodexLogin(home, ticket, () => [process.pid]);
			expect(spy).not.toHaveBeenCalledWith(process.pid, "SIGKILL");
		} finally {
			spy.mockRestore();
		}
	}, 30_000);

	// Right before a signal: the pid still names the process that was found,
	// and it still has the lent dir. A pid is reused, and a look takes time.
	test("a pid that does not have the lent dir is not signalled, whatever found it", async () => {
		const root = newRoot(home);
		const ticket = acquireCodexLogin(home, { what: "task", runId: "01T" });
		lendCodexLogin(home, ticket, root);
		const unrelated = Bun.spawn(["sleep", "60"]);
		try {
			releaseCodexLogin(home, ticket, () => [unrelated.pid]);
			await Bun.sleep(200);
			expect(unrelated.exitCode).toBeNull();
			expect(unrelated.signalCode).toBeNull();
			expect(codexKills(home)).toEqual([]);
		} finally {
			unrelated.kill("SIGKILL");
			await unrelated.exited;
		}
	}, 30_000);

	test("one that ends while the kill is being recorded is not signalled", async () => {
		const root = releasedLoan(home);
		const sandbox = await sandboxOn(root);
		const found = readCodexHold(home)?.leftover ?? [];
		// The line saying what is about to be ended comes between the record
		// and the signal: by then these are gone.
		const warned = spyOn(console, "warn").mockImplementation(() => {
			sandbox.kill("SIGKILL");
			Bun.sleepSync(300);
		});
		const spy = unkillable();
		try {
			recoverCodexCheckout(home);
			expect(warned).toHaveBeenCalled();
			for (const pid of found)
				expect(spy).not.toHaveBeenCalledWith(pid, "SIGKILL");
		} finally {
			spy.mockRestore();
			warned.mockRestore();
			sandbox.kill("SIGKILL");
			await sandbox.exited;
		}
	}, 30_000);

	// A holder can read as dead for a moment while it lives (its boot id was
	// unreadable, say). Seen alive again, the count against it starts over.
	test("a live holder once misread as dead is not ended on that old sighting", async () => {
		const root = newRoot(home);
		const ticket = acquireCodexLogin(home, { what: "task", runId: "01T" });
		lendCodexLogin(home, ticket, root);
		const sandbox = await sandboxOn(root);
		const record = join(home, "agents-state/fleet/codex.checkout.json");
		const written = readFileSync(record, "utf8");
		const misread = () => {
			const r = JSON.parse(readFileSync(record, "utf8")) as {
				holder: { bootId: string };
			};
			r.holder.bootId = "unknown";
			writeFileSync(record, JSON.stringify(r), { mode: 0o600 });
		};
		const readRight = () => {
			const r = JSON.parse(readFileSync(record, "utf8")) as {
				holder: { bootId: string };
			};
			r.holder.bootId = (
				JSON.parse(written) as { holder: { bootId: string } }
			).holder.bootId;
			writeFileSync(record, JSON.stringify(r), { mode: 0o600 });
		};
		try {
			const first = Date.now();
			misread();
			recoverCodexCheckout(home, first);
			expect(JSON.parse(readFileSync(record, "utf8")).leftSince).toBe(first);
			readRight();
			recoverCodexCheckout(home, first + 1_000);
			expect(
				JSON.parse(readFileSync(record, "utf8")).leftSince,
			).toBeUndefined();
			// Misread again, long after: counted from now, not from then.
			misread();
			recoverCodexCheckout(home, first + 10 * CODEX_LEFTOVER_GRACE_MS);
			await Bun.sleep(300);
			expect(sandbox.exitCode).toBeNull();
			expect(codexKills(home)).toEqual([]);
		} finally {
			sandbox.kill("SIGKILL");
			await sandbox.exited;
		}
	}, 30_000);

	// One run's lent dir, and nothing near it: not another run's, not another
	// home's (one project must never end another's), not the folders around or
	// inside it, nor one whose name only starts like it.
	test("ends what has this loan's lent dir, and nothing that has any other", async () => {
		const root = releasedLoan(home);
		const another = randomUUID();
		const lentBy = (h: string) =>
			join(h, "agents/codex/checkout", another, "root");
		const others: Record<string, string> = {
			"another run's lent dir of this home": lentBy(home),
			"another home's lent dir": lentBy(join(base, "other-mfw")),
			"the folder around this one": dirname(root),
			"a folder inside this one": join(root, "sub"),
			"a name that starts like this one": `${root}-old`,
			"the whole home": home,
			// Another test file or run beside this one makes its dirs this way.
			"a lent dir the tests made for another home": newRoot(
				join(base, "beside-mfw"),
			),
		};
		for (const dir of Object.values(others))
			mkdirSync(dir, { recursive: true, mode: 0o700 });
		const leftover = await sandboxOn(root);
		const bystanders = await Promise.all(
			Object.entries(others).map(async ([what, dir]) => ({
				what,
				proc: await sandboxOn(dir),
			})),
		);
		try {
			const found = readCodexHold(home)?.leftover ?? [];
			recoverCodexCheckout(home);
			await leftover.exited;
			await Bun.sleep(300);
			expect(
				bystanders
					.filter((b) => b.proc.exitCode !== null || b.proc.signalCode !== null)
					.map((b) => b.what),
			).toEqual([]);
			expect(codexKills(home)[0]?.pids).toEqual(found);
		} finally {
			for (const p of [leftover, ...bystanders.map((b) => b.proc)]) {
				p.kill("SIGKILL");
				await p.exited;
			}
		}
	}, 60_000);

	// mfw code can run with the lent dir mounted (a check of it, from inside):
	// it must never be what mfw ends.
	test("never ends itself, even when it is one that has the lent dir", async () => {
		const root = releasedLoan(home);
		const script = join(base, "inside.ts");
		writeFileSync(
			script,
			`import * as lane from ${JSON.stringify(MODULE)};
lane.recoverCodexCheckout(${JSON.stringify(home)});
console.log(JSON.stringify({ me: process.pid, has: lane.readCodexHold(${JSON.stringify(home)})?.leftover, ended: lane.codexKills(${JSON.stringify(home)}) }));
`,
		);
		const inside = Bun.spawn(
			[
				Bun.which("bwrap") as string,
				"--unshare-user",
				"--dev-bind",
				"/",
				"/",
				"--tmpfs",
				"/tmp",
				"--bind",
				root,
				"/tmp/codex",
				"--",
				process.execPath,
				"run",
				script,
			],
			{ stdout: "pipe", stderr: "pipe" },
		);
		const [out, err, code] = await Promise.all([
			new Response(inside.stdout).text(),
			new Response(inside.stderr).text(),
			inside.exited,
		]);
		expect({ code, err }).toEqual({ code: 0, err: "" });
		const said = JSON.parse(out) as { me: number; has: number[]; ended: [] };
		expect(said.has).toContain(said.me);
		expect(said.ended).toEqual([]);
	}, 30_000);

	// What recovery finds and cannot end is as stuck as what a release could
	// not: marked so, and the owner told only after it has stayed a while.
	test("a dead holder's survivor is marked as one, and noted only after the stated time", async () => {
		const root = newRoot(home);
		const script = join(base, "die.ts");
		writeFileSync(
			script,
			`import * as lane from ${JSON.stringify(MODULE)};
const t = lane.acquireCodexLogin(${JSON.stringify(home)}, { what: "task", runId: "gone" });
lane.lendCodexLogin(${JSON.stringify(home)}, t, ${JSON.stringify(root)});
process.exit(0);
`,
		);
		expect(Bun.spawnSync([process.execPath, script]).exitCode).toBe(0);
		const sandbox = await sandboxOn(root);
		const spy = unkillable();
		try {
			const first = Date.now();
			recoverCodexCheckout(home, first);
			// Not tried yet: not stuck, however long ago it was seen.
			expect(codexStuck(home, first + 10 * CODEX_STUCK_NOTE_MS)).toBeNull();
			recoverCodexCheckout(home, first + CODEX_LEFTOVER_GRACE_MS + 1);
			expect(readCodexHold(home)).toMatchObject({
				survived: true,
				leftSince: first,
			});
			expect(codexStuck(home, first + CODEX_STUCK_NOTE_MS - 1)).toBeNull();
			expect(codexStuck(home, first + CODEX_STUCK_NOTE_MS)).toMatchObject({
				from: "a task run",
				since: first,
			});
		} finally {
			spy.mockRestore();
			sandbox.kill("SIGKILL");
			await sandbox.exited;
		}
	}, 30_000);

	test("one that will not end is named truthfully: the lane, a task, status and the fix", async () => {
		const root = releasedLoan(home);
		const sandbox = await sandboxOn(root);
		const spy = unkillable();
		try {
			const hold = readCodexHold(home);
			const pids = hold?.leftover.join(" ") ?? "";
			expect(pids).toMatch(/\d/);
			// A waiter's reservation must not hide who really keeps the login.
			reserveCodexLogin(home, "brain");
			const wait = codexTaskWait(home);
			expect(wait?.holder).toBe("leftover");
			expect(wait?.says).toContain("left over from a review");
			expect(wait?.says).toContain("mfw could not end");
			expect(wait?.says).not.toContain("turn of the lead");
			let err: unknown;
			try {
				acquireCodexLogin(home, { what: "brain" });
			} catch (e) {
				err = e;
			}
			expect(err).toBeInstanceOf(CodexLoginBusyError);
			expect((err as CodexLoginBusyError).fix).toContain(`kill -9 ${pids}`);
			expect((err as CodexLoginBusyError).fix).toContain("restart the machine");
			const lane = new CodexLane({ mfwHome: home, ledger: undefined as never });
			const route = { type: "codex-cli", endpoint: false };
			for (const who of ["task", "agent", "brain"] as const)
				expect(lane.waitReason(route, who)).toBe(wait?.says as string);
			expect(lane.holder()?.what).toBe("leftover");
			expect(lane.claimReview(route, "review-2", "desk")?.holder).toBe(
				"leftover",
			);
			expect(checkFleetLogin(home, "codex")).toMatchObject({
				state: "ready",
				inUse: wait?.says,
			});
		} finally {
			spy.mockRestore();
			sandbox.kill("SIGKILL");
			await sandbox.exited;
		}
	}, 30_000);
});

describe("a claim whose process is gone", () => {
	let home: string;
	beforeEach(() => {
		mkdirSync(FIXTURES, { recursive: true });
		home = realpathSync(mkdtempSync(join(FIXTURES, "claim-")));
		seedFleetLogin(home, "codex");
	});
	afterEach(() => rmSync(home, { recursive: true, force: true }));

	const claimThenDie = () => {
		const script = join(home, "claim.ts");
		writeFileSync(
			script,
			`import * as lane from ${JSON.stringify(MODULE)};
lane.claimCodexLogin(${JSON.stringify(home)}, { what: "reviewer", runId: "gone" });
process.exit(0);
`,
		);
		expect(Bun.spawnSync([process.execPath, script]).exitCode).toBe(0);
	};

	test("is said to be a claim that nothing has used, and when it ends", () => {
		claimThenDie();
		expect(codexTaskWait(home)?.says).toBe(
			"a review claimed it and has not started; if nothing starts it, the claim ends by itself within 5 minutes",
		);
		expect(
			codexTaskWait(home, Date.now() + CODEX_CLAIM_MS - 90_000)?.says,
		).toContain("within 2 minutes");
	});

	test("a claim whose process lives reads as a holder", () => {
		claimCodexLogin(home, { what: "reviewer", runId: "mine" });
		expect(codexTaskWait(home)?.says).toBe("a review has it");
	});
});

describe("who is told they wait, when nobody has the login", () => {
	let home: string;
	beforeEach(() => {
		mkdirSync(FIXTURES, { recursive: true });
		home = realpathSync(mkdtempSync(join(FIXTURES, "queue-")));
		seedFleetLogin(home, "codex");
	});
	afterEach(() => rmSync(home, { recursive: true, force: true }));

	test("a waiter that goes first is never said to have it", () => {
		reserveCodexLogin(home, "brain");
		const wait = codexTaskWait(home);
		expect(wait?.says).toBe(
			"a turn of the lead is waiting for it and goes before the next task",
		);
		expect(wait?.says).not.toContain("has it");
		expect(() =>
			new CodexLane({ mfwHome: home, ledger: undefined as never }).claim(
				{ type: "codex-cli", endpoint: false },
				"task",
				"01T",
				"desk",
			),
		).not.toThrow();
	});
});

describe("a daemon whose record of the login is damaged", () => {
	let f: BrainFixture;
	beforeEach(async () => {
		f = await brainFixture({
			project: { provider: { id: "codex-cli", type: "codex-cli" } },
			brain: { routes: [{ provider: "codex-cli", model: "gpt-5.6-sol" }] },
		});
		seedFleetLogin(f.home, "codex");
	}, 60_000);
	afterEach(() => f.cleanup(), 60_000);

	test("puts the note, keeps the lead and a start waiting, and goes on once fixed", async () => {
		const record = join(
			realpathSync(f.home),
			"agents-state/fleet/codex.checkout.json",
		);
		mkdirSync(dirname(record), { recursive: true });
		writeFileSync(record, "{half", { mode: 0o600 });
		const task = await f.svc.tasks.create({
			title: "queued",
			body: "x",
			status: "ready",
		} as never);
		await f.humanMessage("are you there?");
		expect((await f.svc.brainRuntime.tick()).state).toBe("paused");
		expect(await f.turns()).toHaveLength(0);
		const glance = await collectGlance(f.svc as unknown as GlanceSource, {
			items: [],
			now: Date.now(),
		});
		expect(glance.presence.brain.waitingForLogin?.holder).toBe("record");
		const refused = await f.svc.engine.startTask(task.id).then(
			() => null,
			(e: unknown) => e,
		);
		expect((refused as { code?: string }).code).toBe("codex_login_busy");
		expect((refused as Error).message).toStartWith(
			"the codex login cannot be given out: mfw cannot read its record",
		);
		expect((refused as Error).message).not.toContain("a ChatGPT login");
		const note = (await f.svc.inbox.list()).find(
			(i) => i.id === "login_wait:record",
		);
		expect(note?.severity).toBe("critical");
		expect(note?.detail).toContain(`delete ${record}`);
		// The owner does what the note says.
		rmSync(record);
		expect(
			(await f.svc.inbox.list()).filter((i) => i.id === "login_wait:record"),
		).toEqual([]);
	}, 90_000);

	test("a link where lending works gets a note too, and a start says it cannot be given out", async () => {
		const home = realpathSync(f.home);
		const folder = join(home, "agents/codex/checkout");
		const target = join(home, "moved-checkout");
		mkdirSync(target, { recursive: true, mode: 0o700 });
		mkdirSync(dirname(folder), { recursive: true });
		rmSync(folder, { recursive: true, force: true });
		symlinkSync(target, folder);
		const task = await f.svc.tasks.create({
			title: "queued",
			body: "x",
			status: "ready",
		} as never);
		await f.humanMessage("are you there?");
		expect((await f.svc.brainRuntime.tick()).state).toBe("paused");
		expect(await f.turns()).toHaveLength(0);
		const glance = await collectGlance(f.svc as unknown as GlanceSource, {
			items: [],
			now: Date.now(),
		});
		expect(glance.presence.brain.waitingForLogin?.holder).toBe("record");
		const refused = await f.svc.engine.startTask(task.id).then(
			() => null,
			(e: unknown) => e,
		);
		expect((refused as { code?: string }).code).toBe("codex_login_busy");
		expect((refused as Error).message).toStartWith(
			"the codex login cannot be given out: a link stands",
		);
		expect((await f.svc.tasks.get(task.id))?.status).toBe("ready");
		const note = (await f.svc.inbox.list()).find(
			(i) => i.id === "login_wait:record",
		);
		expect(note?.severity).toBe("critical");
		expect(note?.detail).toContain(`the link ${folder}`);
		expect(note?.detail).not.toContain("..");
		rmSync(folder);
		mkdirSync(folder, { mode: 0o700 });
		expect(
			(await f.svc.inbox.list()).filter((i) => i.id === "login_wait:record"),
		).toEqual([]);
	}, 90_000);
});

// A refused claim is either a wait the owner can see the reason of, or a
// failure the lead counts and stops on. Never a quiet wait.
describe("a daemon whose codex lane fails", () => {
	let f: BrainFixture;
	beforeEach(async () => {
		f = await brainFixture({
			project: { provider: { id: "codex-cli", type: "codex-cli" } },
			brain: { routes: [{ provider: "codex-cli", model: "gpt-5.6-sol" }] },
		});
		seedFleetLogin(f.home, "codex");
	}, 60_000);
	afterEach(() => f.cleanup(), 60_000);

	const session = async () => await f.svc.brainRuntime.currentSession();
	/** The back-off over, as if its time had passed. */
	const later = () =>
		f.svc.handle.db.update(brainSessions).set({ retryAfter: null });
	const notes = async () =>
		(await f.svc.inbox.list()).filter(
			(i) => i.kind === "login_wait" || i.kind === "brain_stuck",
		);

	test("a full disk: each turn fails and is counted, and after three the lead says it is stuck", async () => {
		await f.humanMessage("are you there?");
		const full = diskFull(f.home);
		try {
			for (const turn of [1, 2, 3]) {
				expect((await f.svc.brainRuntime.tick()).state).toBe("backoff");
				expect((await session())?.consecutiveFailures).toBe(turn);
				await later();
			}
		} finally {
			full.mockRestore();
		}
		const turns = await f.turns();
		expect(turns.map((t) => t.status)).toEqual(["failed", "failed", "failed"]);
		expect(turns[0]?.error).toContain("ENOSPC");
		expect(turns[0]?.error).toContain("agents-state/fleet");
		expect((await session())?.status).toBe("failed");
		expect((await f.svc.brainRuntime.tick()).state).toBe("failed");
		expect((await notes()).map((i) => i.kind)).toContain("brain_stuck");
	}, 90_000);

	test("a lock held past its wait is a failed turn, counted like any other", async () => {
		await f.humanMessage("are you there?");
		const holder = await holdLaneLock(realpathSync(f.home), f.home);
		try {
			expect((await f.svc.brainRuntime.tick()).state).toBe("backoff");
		} finally {
			holder.kill("SIGKILL");
			await holder.exited;
		}
		const [turn] = await f.turns();
		expect(turn?.status).toBe("failed");
		expect(turn?.error).toContain("SQLITE_BUSY");
		expect(turn?.error).toContain("codex.lane.db");
		expect((await session())?.consecutiveFailures).toBe(1);
	}, 90_000);

	test("a lock file that is a folder: a wait with its note and the fix, and nothing counted or silent", async () => {
		const home = realpathSync(f.home);
		mkdirSync(laneLock(home), { recursive: true });
		await f.humanMessage("are you there?");
		expect((await f.svc.brainRuntime.tick()).state).toBe("paused");
		expect(await f.turns()).toHaveLength(0);
		expect((await session())?.consecutiveFailures).toBe(0);
		const [note, ...more] = await notes();
		expect(more).toEqual([]);
		expect(note).toMatchObject({
			id: "login_wait:record",
			severity: "critical",
		});
		expect(note?.detail).toContain(laneLock(home));
		expect(checkFleetLogin(f.home, "codex").state).toBe("unsafe");
		rmSync(laneLock(home), { recursive: true });
		expect(await notes()).toEqual([]);
	}, 90_000);
});

describe.skipIf(skip !== null)(
	"a daemon whose codex login a stuck process keeps",
	() => {
		let f: BrainFixture;
		beforeEach(async () => {
			f = await brainFixture({
				project: { provider: { id: "codex-cli", type: "codex-cli" } },
				brain: { routes: [{ provider: "codex-cli", model: "gpt-5.6-sol" }] },
			});
			seedFleetLogin(f.home, "codex");
		}, 60_000);
		afterEach(() => f.cleanup(), 60_000);

		test("the lead opens no turn, says on whom, and goes on once the process is gone", async () => {
			const home = realpathSync(f.home);
			const root = releasedLoan(home);
			const sandbox = await sandboxOn(root);
			const spy = unkillable();
			try {
				const task = await f.svc.tasks.create({
					title: "queued",
					body: "x",
					status: "ready",
				} as never);
				await f.humanMessage("are you there?");
				for (let i = 0; i < 4; i++)
					expect((await f.svc.brainRuntime.tick()).state).toBe("paused");
				expect(await f.turns()).toHaveLength(0);
				const said = (await f.svc.handle.db.select().from(events)).filter(
					(e) => e.type === "brain.waiting",
				);
				expect(said).toHaveLength(1);
				expect((said[0]?.payload as { holder: string }).holder).toBe(
					"leftover",
				);
				const glance = await collectGlance(f.svc as unknown as GlanceSource, {
					items: [],
					now: Date.now(),
				});
				expect(glance.presence.brain.waitingForLogin?.holder).toBe("leftover");
				const refused = await f.svc.engine.startTask(task.id).then(
					() => null,
					(e: unknown) => e,
				);
				expect((refused as { code?: string }).code).toBe("codex_login_busy");
				// Tried again and again by the daemon's own looks, which print no
				// line: the desk reads them from the record.
				expect(
					(await f.svc.inbox.list()).find((i) =>
						i.id.startsWith("login_wait:ended:"),
					)?.detail,
				).toContain("left over from a review (run 01REV)");
				const message = (refused as Error).message;
				expect(message).toContain("left over from a review");
				expect(message).not.toContain("that is waiting for it");
				expect(message).not.toContain("turn of the lead");
				expect((await f.svc.tasks.get(task.id))?.status).toBe("ready");

				// After a while of surviving, the owner has a note, through the
				// daemon's own inbox: aged here by the record, not by waiting.
				const record = join(home, "agents-state/fleet/codex.checkout.json");
				const aged = JSON.parse(readFileSync(record, "utf8")) as {
					leftSince: number;
				};
				aged.leftSince -= CODEX_STUCK_NOTE_MS;
				writeFileSync(record, JSON.stringify(aged), { mode: 0o600 });
				const note = (await f.svc.inbox.list()).find(
					(i) => i.id === "login_wait:stuck",
				);
				expect(note?.severity).toBe("critical");
				expect(note?.detail).toContain("kill -9 ");

				// It lets itself be ended now: nobody has to do anything.
				spy.mockRestore();
				await f.svc.brainRuntime.tick();
				await sandbox.exited;
				expect(readCodexHold(home)?.what ?? "free").not.toBe("reviewer");
				// Nothing waits and nothing is stuck. What is left is the record
				// of what mfw ended, to read.
				const after = (await f.svc.inbox.list()).filter(
					(i) => i.kind === "login_wait",
				);
				expect(after.map((i) => i.id.split(":")[1])).toEqual(["ended"]);
				expect(after[0]?.attention).toBe("know");
				expect(after[0]?.detail).toContain("mfw ended");
			} finally {
				spy.mockRestore();
				sandbox.kill("SIGKILL");
				await sandbox.exited;
			}
		}, 90_000);
	},
);
