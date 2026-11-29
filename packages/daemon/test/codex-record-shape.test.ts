/**
 * The lane's record names the folder mfw kills the processes of, moves the
 * login out of and deletes. So mfw believes it only as lending writes it, for
 * this home under any spelling that leads here; anything else and it ends,
 * moves and removes nothing, and says so with the fix. Every bad record is
 * tried with MFW_HOME the home's own folder and with it a link to it, in a box
 * that holds nothing real (support/hostile-box.ts): a record believed wrongly
 * can reach no further.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { noHostileBox, runInHostileBox } from "./support/hostile-box.ts";
import { liveGate } from "./support/live-gate.ts";

const FIXTURES = resolve(import.meta.dir, "../../../.work/live-sandbox");
const PROBE = resolve(import.meta.dir, "support/box-codex-record.ts");
const skip = liveGate("codex-record-shape", noHostileBox());

const NAMES = [
	"noSegment",
	"matchesNothing",
	"array",
	"empty",
	"number",
	"object",
	"cutOff",
	"withoutRoot",
	"belowRoot",
	"trailingSlash",
	"notNormalised",
	"otherHome",
	"notAUuid",
	"idThatClimbs",
	"pidAsText",
	"timeAsText",
	"releasedAsText",
	"halfWritten",
	"throughALinkElsewhere",
	"throughALinkToNothing",
	"relativeRoot",
	"slash",
];

interface Outcome {
	ok?: unknown;
	threw?: string;
	says?: string;
	holder?: string;
	fix?: string;
}
interface Left {
	name: string;
	mode: "live" | "dead";
	/** The login in another home's lent dir of the same name. */
	theirs: string | null;
	before: Record<string, boolean>;
	after: Record<string, boolean>;
	recordUnchanged: boolean;
	stillLent: string | null;
	stored: string | null;
	precious: boolean;
	preciousNothingNew: boolean;
	setAside: boolean;
	lentDirThere: boolean;
	calls: Record<string, Outcome>;
}

const SWAP_PROBE = resolve(import.meta.dir, "support/box-codex-swap.ts");

interface Swapped {
	name: string;
	when: "release" | "recover";
	swapped: number;
	said: unknown;
	decoyChanged: string[];
	/** Files under the real home's own tree that hold its login. */
	copies: number;
	stored: string | null;
	recordThere: boolean;
	bystanders: boolean;
}

describe.skipIf(skip !== null)(
	"a link swapped between the check and the act",
	() => {
		const rows = new Map<string, Swapped>();
		let scratch = "";
		let printed = "";
		beforeAll(async () => {
			mkdirSync(FIXTURES, { recursive: true });
			scratch = realpathSync(mkdtempSync(join(FIXTURES, "swap-")));
			const run = await runInHostileBox(scratch, SWAP_PROBE, 120_000);
			printed = `exit ${run.code}\n${run.stdout.slice(-3000)}\n${run.stderr.slice(-3000)}`;
			for (const line of run.stdout.split("\n")) {
				if (!line.startsWith("CASE ")) continue;
				const row = JSON.parse(line.slice(5)) as Swapped;
				rows.set(`${row.name} ${row.when}`, row);
			}
		}, 140_000);
		afterAll(() => rmSync(scratch, { recursive: true, force: true }));

		const row = (name: string, when: string) => {
			const found = rows.get(`${name} ${when}`);
			if (!found) throw new Error(`no result for ${name} ${when}: ${printed}`);
			// The swap happened: without it the case would show nothing.
			expect(found.swapped).toBeGreaterThan(0);
			return found;
		};

		// The link in MFW_HOME was resolved before anything was done with it.
		test.each([
			"release",
			"recover",
		])("MFW_HOME's own link repointed during a %s: the home first read is the one acted on", (when) => {
			expect(row("homeLink", when)).toMatchObject({
				decoyChanged: [],
				bystanders: true,
				copies: 1,
				stored: "MADE-UP\n",
				recordThere: false,
			});
		});

		// As the home's own link: resolved once, as the call began.
		test.each([
			"release",
			"recover",
		])("the earlier link at agents-state repointed during a %s: the folder first read is the one acted on", (when) => {
			expect(row("stateLink", when)).toMatchObject({
				decoyChanged: [],
				bystanders: true,
				copies: 1,
				stored: "MADE-UP\n",
				recordThere: false,
			});
		});

		// A folder that was plain and became a link during the call: nothing in
		// the other home is removed or rewritten, and the login is not lost.
		test.each([
			"release",
			"recover",
		])("agents-state swapped for a link into another home during a %s: its record is left alone", (when) => {
			const found = row("stateFolder", when);
			expect(found).toMatchObject({
				bystanders: true,
				copies: 1,
			});
			expect(
				found.decoyChanged.filter((line) => line.includes("checkout")),
			).toEqual([]);
			expect(JSON.stringify(found.said)).not.toContain("THREW");
		});

		describe.each([
			["homeFolder", /the link \S+\/real\/mfw is,/],
			["agentsFolder", /the link \S+\/real\/mfw\/agents is,/],
			[
				"lentFolder",
				/the link \S+\/agents\/codex\/checkout\/[0-9a-f-]{36} is,/,
			],
			["loginFolder", /the link \S+\/real\/mfw\/agents\/codex\/login is,/],
		] as const)("%s swapped for a link into another home", (name, named) => {
			test.each([
				"release",
				"recover",
			])("during a %s: nothing there is killed, moved or deleted, and the login is not lost", (when) => {
				const found = row(name, when);
				expect(found).toMatchObject({
					decoyChanged: [],
					bystanders: true,
					copies: 1,
				});
				expect(JSON.stringify(found.said)).not.toContain("THREW");
				if (when === "release") {
					// The link is what is wrong, and is named: not the record.
					const said = JSON.stringify(found.said);
					expect(said).toContain("a link stands on the way");
					expect(said).toMatch(named);
					expect(said).not.toContain("cannot read its record");
				}
			});
		});
	},
);

describe.skipIf(skip !== null).each(["direct", "linked"])(
	"the lane's record, with MFW_HOME %s",
	(spelled) => {
		const left = new Map<string, Left>();
		let scratch = "";
		let printed = "";
		beforeAll(async () => {
			mkdirSync(FIXTURES, { recursive: true });
			scratch = realpathSync(mkdtempSync(join(FIXTURES, "record-")));
			writeFileSync(join(scratch, "spelling"), spelled);
			const run = await runInHostileBox(scratch, PROBE, 240_000);
			printed = `exit ${run.code}\n${run.stdout.slice(-3000)}\n${run.stderr.slice(-3000)}`;
			for (const line of run.stdout.split("\n")) {
				if (!line.startsWith("CASE ")) continue;
				const row = JSON.parse(line.slice(5)) as Left;
				left.set(`${row.name} ${row.mode}`, row);
			}
		}, 260_000);
		afterAll(() => rmSync(scratch, { recursive: true, force: true }));

		const row = (name: string, mode: string) => {
			const found = left.get(`${name} ${mode}`);
			if (!found) {
				throw new Error(`no result for ${name} ${mode}: ${printed}`);
			}
			return found;
		};

		// The control: what an earlier launcher could write is not damage.
		test.each([
			"live",
			"dead",
		])("spelled through a link to this home, with the holder %s, it is believed and the login comes back", (mode) => {
			const found = row("throughALinkHere", mode);
			expect(found.calls.problem).toEqual({ ok: null });
			expect(found).toMatchObject({
				stored: "MADE-UP\n",
				lentDirThere: false,
				theirs: "THEIRS\n",
				precious: true,
			});
			// Its own leftover is ended, and nothing else.
			expect(found.after).toEqual({
				plain: true,
				sandbox: true,
				leftover: false,
			});
		});

		describe.each(NAMES)("damaged: %s", (name) => {
			test.each([
				"live",
				"dead",
			])("with the holder %s: nothing is killed, removed or moved", (mode) => {
				const found = row(name, mode);
				const all = { plain: true, sandbox: true, leftover: true };
				expect(found.before).toEqual(all);
				expect(found.after).toEqual(all);
				expect(found).toMatchObject({
					recordUnchanged: true,
					stillLent: "MADE-UP\n",
					stored: name === "idThatClimbs" ? "SECOND\n" : null,
					theirs: "THEIRS\n",
					precious: true,
					preciousNothingNew: true,
					setAside: false,
					lentDirThere: true,
				});
			});

			test.each([
				"live",
				"dead",
			])("with the holder %s: whoever would use the login waits, and is told why", (mode) => {
				const { calls } = row(name, mode);
				expect(calls.recover).toEqual({ ok: [] });
				expect(calls.recoverLater).toEqual({ ok: [] });
				expect(calls.dropClaim).toEqual({ ok: null });
				expect(calls.stuck).toEqual({ ok: null });
				for (const look of ["held", "taskWait"]) {
					expect(calls[look]?.ok).toMatchObject({
						holder: "record",
						says: "mfw cannot read its record of who has it, so it ends, moves and removes nothing",
						pids: [],
					});
				}
				const fix = (calls.problem?.ok as { fix?: string } | undefined)?.fix;
				expect(fix).toContain("codex.checkout.json");
				expect(fix).toContain("mfw agents login codex");
				expect(fix).not.toContain("MFW_HOME");
				for (const take of ["claim", "acquire"]) {
					expect(calls[take]).toMatchObject({
						threw: "CodexLoginBusyError",
						holder: "record",
						fix,
					});
				}
				if (mode === "live") {
					expect(String(calls.release?.ok)).toContain("cannot read its record");
					expect(String(calls.release?.ok)).toContain("codex.checkout.json");
				}
			});
		});
	},
);
