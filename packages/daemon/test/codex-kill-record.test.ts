/**
 * The daemon's looks tidy the Codex lane on their way, and most keep no line of
 * what they did. So a kill is recorded where the signal is sent: in a record
 * the owner reads at `mfw agents status codex` and on the desk, and on stderr,
 * whatever the caller does. What cannot be recorded is not signalled. A real
 * bwrap sandbox, made-up content only.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { CodexLane } from "../src/codex-lane.ts";
import {
	acquireCodexLogin,
	CODEX_STUCK_NOTE_MS,
	type CodexLoginBusyError,
	claimCodexLogin,
	codexHeld,
	codexKills,
	codexStuck,
	lendCodexLogin,
	readCodexHold,
	recoverCodexCheckout,
	releaseCodexLogin,
} from "../src/containment/codex-checkout.ts";
import { runAgentsCommand } from "../src/containment/fleet-cli.ts";
import { assertLoginFree } from "../src/containment/fleet-config.ts";
import { codexLoginRunFix, type LoginRun } from "../src/refusal-fix.ts";
import {
	newRoot,
	noSandbox,
	releasedLoan,
	sandboxOn,
	unkillable,
} from "./support/codex-leftover.ts";
import { seedFleetLogin } from "./support/fleet-login.ts";
import { liveGate } from "./support/live-gate.ts";

const FIXTURES = resolve(import.meta.dir, "../../../.work/live-sandbox");
const skip = liveGate("codex-kill-record", noSandbox());

describe.skipIf(skip !== null)("every process mfw ends is on record", () => {
	let base: string;
	let home: string;
	let warned: ReturnType<typeof spyOn<Console, "warn">>;
	beforeEach(() => {
		mkdirSync(FIXTURES, { recursive: true });
		base = realpathSync(mkdtempSync(join(FIXTURES, "kills-")));
		home = join(base, "mfw");
		mkdirSync(home, { mode: 0o700 });
		seedFleetLogin(home, "codex");
		warned = spyOn(console, "warn").mockImplementation(() => {});
	});
	afterEach(() => {
		warned.mockRestore();
		rmSync(base, { recursive: true, force: true });
	});

	const said = () => warned.mock.calls.flat().join("\n");
	const lane = () =>
		new CodexLane({ mfwHome: home, ledger: undefined as never });
	const route = { type: "codex-cli", endpoint: false };
	const PATHS: [string, () => unknown][] = [
		["the dispatcher's look", () => lane().waitReason(route, "task")],
		["the lead's look", () => lane().waitReason(route, "brain")],
		["a start's claim", () => lane().claim(route, "task", "01NEXT", "desk")],
		[
			"a review's claim",
			() => lane().claimReview(route, "01NEXT-review", "desk"),
		],
		["a launch's early look", () => assertLoginFree(home, "codex", "01NEXT")],
		["a launch's taking", () => acquireCodexLogin(home, { what: "brain" })],
		["a status", () => recoverCodexCheckout(home)],
	];

	test.each(PATHS)(
		"%s: kept for the owner, and printed",
		async (_, look) => {
			const root = releasedLoan(home);
			const sandbox = await sandboxOn(root);
			try {
				const before = readCodexHold(home)?.leftover ?? [];
				expect(before.length).toBeGreaterThan(0);
				look();
				await sandbox.exited;
				const [kill, ...more] = codexKills(home);
				expect(more).toEqual([]);
				expect(kill).toMatchObject({
					from: "a review",
					runId: "01REV",
					survived: [],
					times: 1,
				});
				expect([...(kill?.pids ?? [])].sort()).toEqual([...before].sort());
				expect(said()).toContain(
					`codex: mfw is ending processes ${kill?.pids.join(", ")}, left over from a review (run 01REV)`,
				);
			} finally {
				sandbox.kill("SIGKILL");
				await sandbox.exited;
			}
		},
		30_000,
	);

	test("a release that has to end its own run's processes records them too", async () => {
		const root = newRoot(home);
		const ticket = acquireCodexLogin(home, { what: "task", runId: "01OWN" });
		lendCodexLogin(home, ticket, root);
		const sandbox = await sandboxOn(root);
		try {
			releaseCodexLogin(home, ticket);
			await sandbox.exited;
			expect(codexKills(home)).toMatchObject([
				{ from: "a task run", runId: "01OWN", survived: [] },
			]);
		} finally {
			sandbox.kill("SIGKILL");
			await sandbox.exited;
		}
	}, 30_000);

	test("one that survives is one entry however often it is tried again, and says so", async () => {
		const root = releasedLoan(home);
		const sandbox = await sandboxOn(root);
		const spy = unkillable();
		try {
			for (let i = 0; i < 4; i++) recoverCodexCheckout(home);
			const [kill, ...more] = codexKills(home);
			expect(more).toEqual([]);
			expect(kill?.times).toBe(4);
			expect(kill?.survived.length).toBeGreaterThan(0);
			expect(warned).toHaveBeenCalledTimes(1);
		} finally {
			spy.mockRestore();
			sandbox.kill("SIGKILL");
			await sandbox.exited;
		}
	}, 30_000);

	const kills = () => join(home, "agents-state/fleet/codex.kills.json");
	/** A folder where the record of kills goes: it cannot be written. */
	const breakKills = () => mkdirSync(join(kills(), "x"), { recursive: true });
	/** Nothing said of what stays may claim mfw did anything to it. */
	const CLAIMS = /could not end|tried|tries again to end|keeps trying/i;
	const stuckNow = () => codexStuck(home, Date.now() + CODEX_STUCK_NOTE_MS);

	test("what cannot be recorded is not signalled, and nothing says mfw tried", async () => {
		const root = releasedLoan(home);
		const sandbox = await sandboxOn(root);
		breakKills();
		try {
			expect(recoverCodexCheckout(home)).toEqual([]);
			expect(recoverCodexCheckout(home)).toEqual([]);
			await Bun.sleep(200);
			expect(sandbox.exitCode).toBeNull();
			expect(said()).toContain("could not record that it was ending");
			const says = codexHeld(home)?.says ?? "";
			expect(says).toContain("signals nothing now");
			expect(says).not.toMatch(CLAIMS);
			// Still the owner's to hear of, with what is wrong and both ways out.
			const stuck = stuckNow();
			expect(stuck?.unrecorded).toBe(true);
			expect(stuck?.fix).toContain(kills());
			expect(stuck?.fix).toContain("kill -9 ");
			expect(stuck?.fix).not.toMatch(CLAIMS);
			// So with what a refused start is told, there and on its desk's note.
			let refusal: CodexLoginBusyError | undefined;
			try {
				acquireCodexLogin(home, { what: "brain" });
			} catch (err) {
				refusal = err as CodexLoginBusyError;
			}
			expect(refusal?.fix).toContain(kills());
			expect(refusal?.fix).toContain("kill -9 ");
			expect(`${refusal?.message} ${refusal?.fix}`).not.toMatch(CLAIMS);
			const kept = lane().loginNow().run;
			expect(kept).toEqual({
				runId: "01REV",
				leftover: true,
				unrecorded: true,
			});
			const noted = codexLoginRunFix(kept as LoginRun, false).text;
			expect(noted).toContain("mfw signals nothing now");
			expect(noted).not.toMatch(/tries|trying|could not end/i);

			// Whoever is refused is told the same, not that mfw keeps trying: a
			// claim, a launch's early look and its taking.
			for (const take of [
				() => claimCodexLogin(home, { what: "task", runId: "01NEXT" }),
				() => assertLoginFree(home, "codex", "01NEXT"),
				() => acquireCodexLogin(home, { what: "brain" }),
			]) {
				let refused: unknown;
				try {
					take();
				} catch (err) {
					refused = err;
				}
				const { fix } = refused as { fix: string };
				expect(fix).toContain(kills());
				expect(fix).toContain("kill -9 ");
				expect(fix).not.toMatch(CLAIMS);
			}
			// A folder stands where the file goes here: "make it writable" alone
			// would not end it.
			expect(stuck?.fix).toContain("what stands in its place");

			// The record can be written again: the next look ends them.
			rmSync(kills(), { recursive: true, force: true });
			recoverCodexCheckout(home);
			await sandbox.exited;
			expect(codexKills(home)).toMatchObject([{ survived: [] }]);
			expect(codexHeld(home)).toBeNull();
		} finally {
			sandbox.kill("SIGKILL");
			await sandbox.exited;
		}
	}, 30_000);

	// The wait says mfw signals nothing only for a turn at ending them that
	// could not be recorded, and a refused start's note must say the same.
	test("with no turn at ending them yet, neither the wait nor a note says mfw signals nothing", async () => {
		const root = releasedLoan(home);
		const sandbox = await sandboxOn(root);
		breakKills();
		try {
			recoverCodexCheckout(home);
			const record = join(home, "agents-state/fleet/codex.checkout.json");
			const { survived: _, ...noTurn } = JSON.parse(
				readFileSync(record, "utf8"),
			);
			expect(noTurn.unrecorded).toBe(true);
			writeFileSync(record, JSON.stringify(noTurn));
			expect(codexHeld(home)?.says).not.toContain("signals nothing");
			expect(codexHeld(home)?.fix).toBeUndefined();
			expect(lane().loginNow().run?.unrecorded).toBe(false);
		} finally {
			sandbox.kill("SIGKILL");
			await sandbox.exited;
		}
	}, 30_000);

	test("a release that cannot record says it signals nothing", async () => {
		const root = newRoot(home);
		const ticket = acquireCodexLogin(home, { what: "task", runId: "01OWN" });
		lendCodexLogin(home, ticket, root);
		const sandbox = await sandboxOn(root);
		breakKills();
		try {
			const lines = releaseCodexLogin(home, ticket).join("\n");
			expect(sandbox.exitCode).toBeNull();
			expect(lines).toContain("the login stays lent");
			expect(lines).toContain("signals nothing now");
			expect(lines).not.toMatch(CLAIMS);
			expect(codexHeld(home)?.says).toContain("signals nothing now");
			expect(stuckNow()?.unrecorded).toBe(true);
		} finally {
			sandbox.kill("SIGKILL");
			await sandbox.exited;
		}
	}, 30_000);

	// What is said is what is so now, so it needs no memory of what mfw did.
	test("what is said follows the record of kills as it breaks and mends", async () => {
		const root = releasedLoan(home);
		const sandbox = await sandboxOn(root);
		const spy = unkillable();
		const look = () => {
			recoverCodexCheckout(home);
			return {
				says: codexHeld(home)?.says ?? "",
				unrecorded: stuckNow()?.unrecorded,
			};
		};
		try {
			for (const _ of [1, 2]) {
				breakKills();
				const broken = look();
				expect(broken.says).toContain("signals nothing now");
				expect(broken.says).not.toMatch(CLAIMS);
				expect(broken.unrecorded).toBe(true);
				rmSync(kills(), { recursive: true, force: true });
				const mended = look();
				expect(mended.says).toContain("mfw could not end");
				expect(mended.unrecorded).toBe(false);
				rmSync(kills(), { force: true });
			}
		} finally {
			spy.mockRestore();
			sandbox.kill("SIGKILL");
			await sandbox.exited;
		}
	}, 30_000);

	/** `mfw agents status codex`, as the owner's terminal runs it. */
	const status = async () => {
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
	};

	// Nothing else may start while it stays, so status is not a success, and
	// it says what to do at once: the desk's note waits a while.
	test("while one stays after mfw's turn, status fails and says how to end it", async () => {
		const root = releasedLoan(home);
		const sandbox = await sandboxOn(root);
		const spy = unkillable();
		try {
			const stuck = await status();
			expect(stuck.code).toBe(1);
			expect(stuck.said).toContain("left over from a review");
			expect(stuck.said).toMatch(/Fix: .*kill -9 \d/);
			spy.mockRestore();
			const ended = await status();
			expect(ended.said).not.toContain("kill -9");
			expect(ended.code).toBe(0);
		} finally {
			spy.mockRestore();
			sandbox.kill("SIGKILL");
			await sandbox.exited;
		}
	}, 30_000);

	test("a later status lists what mfw ended", async () => {
		const root = releasedLoan(home);
		const sandbox = await sandboxOn(root);
		try {
			lane().waitReason(route, "task");
			await sandbox.exited;
			const { said: printed } = await status();
			const pids = codexKills(home)[0]?.pids.join(", ");
			expect(printed).toContain(
				`mfw ended processes ${pids}, left over from a review (run 01REV)`,
			);
		} finally {
			sandbox.kill("SIGKILL");
			await sandbox.exited;
		}
	}, 30_000);
});
