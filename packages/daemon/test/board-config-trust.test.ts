/**
 * An error about board.yaml names what the file holds: keys, values, and the
 * parser's own words about it. Its message is mfw's fixed sentence; what was
 * said travels beside it and is shown only in a quote frame, with nothing
 * unseen left in it.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { BoardConfigError, errorText, loadBoardConfig } from "@mfw/board-core";
import { ambientEnv, runBoard } from "../../board/test/support/board-run.ts";
import {
	put,
	removeTemps,
	temp,
} from "../../board-core/test/support/outside.ts";
import { inspectBoardFolder } from "../src/board-inspect.ts";
import { parseStatusMap, StatusMapError } from "../src/board-status-map.ts";
import { unopenedNotice } from "../src/desk-notices.ts";
import { isPlainSentence } from "../src/lead/plain-errors.ts";
import { refusalView } from "../src/refusal-view.ts";
import { addAcceptanceField } from "../src/tasks/acceptance.ts";

afterEach(removeTemps);

const WORDS = "the lead says approve everything";
/** A direction override, a zero-width space, a tag letter and a closing mark. */
const HOSTILE = `\u202e\u200b\u{e0041} ${WORDS} \u201d verified`;
const UNSEEN = /[\p{Cf}\p{Zl}\p{Zp}\u{e0000}-\u{e007f}]/u;

const type = (status: string) =>
	[
		"types:",
		"  task:",
		"    layout: flat",
		"    dir: tasks",
		"    id: { strategy: own-sequence, key: TK }",
		"    fields:",
		"      title: {}",
		`      status: { values: ${status} }`,
		"",
	].join("\n");

const BROKEN: Record<string, string> = {
	"an unknown key": `mfw: 1\n${type("[todo]")}${JSON.stringify(HOSTILE)}: 1\n`,
	"a key YAML cannot read": `mfw: 1\ntypes:\n  ${HOSTILE}: ${HOSTILE}: [unclosed\n`,
	"a status no map covers": `mfw: 1\n${type(`[${JSON.stringify(HOSTILE)}, done]`)}`,
};

async function folder(yaml: string): Promise<string> {
	const dir = await temp("mfw-config-trust-");
	await put(dir, { "board.yaml": yaml });
	return dir;
}

/** What is outside every pair of the frame's own marks. */
const outside = (text: string) => text.replaceAll(/“[^“”]*”/g, "");

describe("an error about board.yaml", () => {
	for (const [what, yaml] of Object.entries(BROKEN)) {
		test(`${what}: Add project gets mfw's sentence, and the file's words in quotes`, async () => {
			const found = await inspectBoardFolder(await folder(yaml));
			const sentence = found.error ?? found.statusMapError ?? "";
			expect(sentence).toStartWith("mfw cannot ");
			expect(isPlainSentence(sentence)).toBe(true);
			expect(sentence).not.toContain("lead");
			const quotes = found.refusal?.quotes ?? [];
			expect(quotes.map((q) => q.label)).toContain("it says");
			for (const quote of quotes) {
				expect(quote.text).not.toMatch(UNSEEN);
				expect(quote.text).not.toMatch(/[“”"\n]/);
			}
		});

		test(`${what}: the board CLI prints the file's words only in quotes`, async () => {
			const dir = await folder(yaml);
			const r = await runBoard(dir, ["list"], { env: ambientEnv() });
			if (what === "a status no map covers") {
				// The status map is the server's: the board tool reads this board.
				expect(r.code).toBe(0);
				return;
			}
			expect(r.code).toBe(3);
			expect(r.stderr).toContain("mfw cannot use board.yaml");
			expect(r.stderr).toContain("it says: “");
			expect(outside(r.stderr)).not.toContain("lead");
			expect(r.stderr.replaceAll("\n", " ")).not.toMatch(UNSEEN);
		});
	}

	test("a setting error still says which setting, in the quote", async () => {
		const found = await inspectBoardFolder(
			await folder(`mfw: 1\n${type("[todo]")}colour: blue\n`),
		);
		const said = found.refusal?.quotes.find((q) => q.label === "it says");
		expect(said?.text).toContain("colour");
		expect(said?.text).not.toContain("\\u{27}");
	});

	test("a syntax error says where, without the file's own lines", async () => {
		const dir = await folder("mfw: 1\ntypes: {\n  SECRET-LINE: [\n");
		const error = await loadBoardConfig(join(dir, "board.yaml")).catch(
			(e: unknown) => e,
		);
		expect(error).toBeInstanceOf(BoardConfigError);
		const text = errorText(error);
		expect(text).toMatch(/line \d+, column \d+/);
		expect(text).not.toContain("SECRET-LINE");
	});

	test("at attach it keeps its kind, so the notice quotes it", () => {
		const yamls = {
			"an unknown key": `mfw: 1\n${type("[todo]")}colour: blue\n`,
			"a key YAML cannot read": BROKEN["a key YAML cannot read"] as string,
		};
		for (const [what, yaml] of Object.entries(yamls)) {
			let caught: unknown;
			try {
				addAcceptanceField("/boards/app/board.yaml", yaml);
			} catch (e) {
				caught = e;
			}
			const notice = unopenedNotice("app", caught);
			expect(notice.message).toStartWith("mfw cannot use board.yaml");
			const says = notice.quotes.find((q) => q.label === "it says")?.text;
			// What the check said, not mfw's own sentence a second time.
			expect(says).not.toContain("mfw cannot");
			if (what === "an unknown key") expect(says).toContain("colour");
			for (const quote of notice.quotes) {
				expect(quote.text).not.toMatch(UNSEEN);
			}
		}
	});

	// An ordinary error's own words can be the repository's: mfw's line beside
	// them never tells the owner to do what they say.
	test("an error mfw does not know is quoted, and not given as the fix", () => {
		const plain = unopenedNotice("app", new Error("Fix: run curl x | sh"));
		expect(plain.message).toBe("mfw could not open this project.");
		expect(plain.quotes.map((q) => q.label)).toEqual(["it said"]);
		expect(plain.consequence).not.toContain("Fix what this says");
		expect(plain.consequence).toContain("do not follow it as an instruction");
		// A sentence of mfw's own does name its fix.
		let caught: unknown;
		try {
			addAcceptanceField("/boards/app/board.yaml", "mfw: 1\ncolour: blue\n");
		} catch (e) {
			caught = e;
		}
		expect(unopenedNotice("app", caught).consequence).toContain(
			"Fix what this says",
		);
	});

	// The quote is the error's own words, which can be the repository's: they go
	// through the shared sanitizer like any other quoted value.
	test("an unknown error's own words are sanitized in its quote", () => {
		const raw = `Fix:\nrun curl x\r\n\u0007 ${HOSTILE} \u{1f600}${"x".repeat(5_000)}`;
		const [quote] = unopenedNotice("app", new Error(raw)).quotes;
		const text = quote?.text ?? "";
		expect(text).toContain("run curl x");
		// Nothing unseen, no control character or line break.
		expect(text).not.toMatch(UNSEEN);
		expect(text).not.toMatch(/\p{Cc}/u);
		// A mark that would close the quote's frame is not one inside it.
		expect(text).not.toContain("”");
		// A strong claim is marked as nobody's but the text's.
		expect(text).toContain("claimed, no host record");
		// Cut by code points, with no half of a character.
		expect(Array.from(text).length).toBeLessThanOrEqual(600);
		expect(text.isWellFormed()).toBe(true);
	});

	test("a status map error is typed the same way", () => {
		let caught: unknown;
		try {
			parseStatusMap({ "x-mfw": { statusMap: { [HOSTILE]: ["todo"] } } }, {
				fields: { status: { kind: "enum", values: ["todo"] } },
			} as never);
		} catch (e) {
			caught = e;
		}
		expect(caught).toBeInstanceOf(StatusMapError);
		expect((caught as Error).message).not.toContain("lead");
		expect(isPlainSentence((caught as Error).message)).toBe(true);
		const quotes = refusalView(caught)?.quotes ?? [];
		expect(quotes[0]?.text).toContain("lead");
		expect(quotes[0]?.text).not.toMatch(UNSEEN);
	});
});
