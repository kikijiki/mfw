/**
 * The folder of the lane's records, when it is a link the owner made earlier:
 * `agents-state`, or the `fleet` folder in it. Resolved once per call, like the
 * home itself, so the lane works as in a plain folder. And what a release says
 * of the login is where it is. Stand-in processes and made-up content only.
 */
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	setDefaultTimeout,
	test,
} from "bun:test";
import { randomUUID } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
	acquireCodexLogin,
	claimCodexLogin,
	codexHeld,
	codexRecordProblem,
	lendCodexLogin,
	readCodexHold,
	recoverCodexCheckout,
	releaseCodexClaim,
	releaseCodexLogin,
} from "../src/containment/codex-checkout.ts";
import { checkFleetLogin } from "../src/containment/fleet-config.ts";
import { fakeLoginPath, seedFleetLogin } from "./support/fleet-login.ts";

// Every loan here is a dozen or more writes made durable one at a time (fsync),
// and on a busy disk a single one can take hundreds of milliseconds: more, all
// told, than the five seconds a test is given unless it says otherwise.
setDefaultTimeout(30_000);

const FIXTURES = resolve(import.meta.dir, "../../../.work/live-sandbox");
const MODULE = resolve(import.meta.dir, "../src/containment/codex-checkout.ts");

let base: string;
let real: string;
beforeEach(() => {
	mkdirSync(FIXTURES, { recursive: true });
	base = realpathSync(mkdtempSync(join(FIXTURES, "state-")));
	real = join(base, "real/mfw");
	mkdirSync(real, { recursive: true, mode: 0o700 });
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

/** This file's own name: processes are matched by it across the whole machine. */
const LENT = randomUUID();
const newRoot = (home: string) => {
	const root = join(home, "agents/codex/checkout", LENT, "root");
	mkdirSync(root, { recursive: true, mode: 0o700 });
	return root;
};

/** `folder` of the home, moved elsewhere with a link left at its name. */
function moveAndLink(folder: string): string {
	const moved = join(base, "moved", folder);
	mkdirSync(moved, { recursive: true, mode: 0o700 });
	mkdirSync(dirname(join(real, folder)), { recursive: true, mode: 0o700 });
	symlinkSync(moved, join(real, folder));
	return moved;
}

/** Another process takes the login, lends it, and dies without a word. */
function dieHolding(home: string, root: string) {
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

describe.each([
	"agents-state",
	"agents-state/fleet",
])("%s as a link that was already there", (folder) => {
	describe.each(["plain", "linked"])("with the home %s", (spelled) => {
		let home: string;
		/** Where the lane's records really are. */
		let records: string;
		beforeEach(() => {
			const moved = moveAndLink(folder);
			records = folder === "agents-state" ? join(moved, "fleet") : moved;
			home = real;
			if (spelled === "linked") {
				home = join(base, "mfw-link");
				symlinkSync(real, home);
			}
			seedFleetLogin(home, "codex");
		});
		const record = () => join(records, "codex.checkout.json");
		const free = () => {
			expect(existsSync(record())).toBe(false);
			expect(codexRecordProblem(home)).toBeNull();
			expect(codexHeld(home)).toBeNull();
			expect(checkFleetLogin(home, "codex")).toEqual({ state: "ready" });
		};

		test("a loan ends with nothing to say and nothing on record, again and again", () => {
			const ino = statSync(fakeLoginPath(real, "codex")).ino;
			for (const runId of ["r1", "r2"]) {
				claimCodexLogin(home, { what: "task", runId });
				const ticket = acquireCodexLogin(home, { what: "task", runId });
				lendCodexLogin(home, ticket, newRoot(home));
				expect(existsSync(record())).toBe(true);
				expect(releaseCodexLogin(home, ticket)).toEqual([]);
				expect(statSync(fakeLoginPath(real, "codex")).ino).toBe(ino);
				free();
			}
		});

		test("a dead holder's login comes back at the next look", () => {
			dieHolding(home, newRoot(home));
			expect(recoverCodexCheckout(home)).toEqual([]);
			free();
			releaseCodexClaim(home, "r3");
			claimCodexLogin(home, { what: "task", runId: "r3" });
			expect(readCodexHold(home)?.runId).toBe("r3");
		});
	});
});

describe("what a release says of the login", () => {
	// The record cannot be removed, so mfw cannot finish; the login itself is
	// already back by then, and no line may say that the run still has it.
	test("once it is back it is never said to have stayed with the run", () => {
		seedFleetLogin(real, "codex");
		const ticket = acquireCodexLogin(real, { what: "task", runId: "r1" });
		lendCodexLogin(real, ticket, newRoot(real));
		const records = join(real, "agents-state/fleet");
		chmodSync(records, 0o500);
		let said = "";
		try {
			said = releaseCodexLogin(real, ticket).join("\n");
		} finally {
			chmodSync(records, 0o700);
		}
		expect(readdirSync(dirname(fakeLoginPath(real, "codex")))).toEqual([
			"auth.json",
		]);
		expect(said).toContain("the login is back where mfw keeps it");
		expect(said).not.toContain("stays where this run had it");
		expect(said).toContain("Fix: ");
		recoverCodexCheckout(real);
		expect(codexRecordProblem(real)).toBeNull();
		expect(readCodexHold(real)).toBeNull();
	});
});
