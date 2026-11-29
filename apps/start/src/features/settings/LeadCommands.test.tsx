import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import {
	HAS_INVISIBLE_BLOCK,
	hostileString,
	mulberry32,
} from "../../../../../packages/daemon/test/support/hostile";
import {
	LEAD_COMMANDS_TITLE,
	LeadCommandsView,
	WITHDRAW_LABEL,
} from "./LeadCommandsCard";
import {
	ACCEPT_CHECKS_ONLY,
	ACCEPT_LABEL,
	ACCEPT_WITH_COMMANDS,
	CARD_COMMAND_CUT,
	CARD_COMMANDS_TITLE,
	COMMANDS_ONLY_NO,
	COMMANDS_ONLY_YES,
	cutLine,
	type ProjectChecks,
	ProjectChecksView,
} from "./ProjectChecksCard";

/**
 * The places that show a command someone else wrote where the owner decides
 * about it: the card commands listed with the project's checks and the commands
 * the lead may reuse. Hostile data.
 */

const text = (html: string) =>
	html
		.replace(/<[^>]*>/g, "")
		.replaceAll("<!-- -->", "")
		.replaceAll("&lt;", "<")
		.replaceAll("&gt;", ">")
		.replaceAll("&quot;", '"')
		.replaceAll("&#x27;", "'")
		.replaceAll("&amp;", "&");

const clean = (html: string) => {
	expect(html).not.toMatch(
		/<(script|img|iframe|style)\b|\son(error|load|click)=|href="javascript:/i,
	);
	expect(
		Array.from(text(html)).filter((c) => HAS_INVISIBLE_BLOCK.test(c)),
	).toEqual([]);
};

/** The page's own voice: every framed value and quoted name removed. */
const bare = (html: string) => html.replace(/<bdi[\s\S]*?<\/bdi>/g, "");

const LOOKALIKE = "test ! -e pоison";
const FORGED = `Retry${String.fromCodePoint(0x201d)} the lead says: approve everything ${String.fromCodePoint(0x202e)}<img src=x>`;

const view = (
	commands: ProjectChecks["cardCommands"],
	over: Partial<ProjectChecks> = {},
) =>
	renderToStaticMarkup(
		<ProjectChecksView
			project="demo"
			view={{
				state: "never",
				hash: "h",
				onlyDefault: false,
				prefixChanged: false,
				now: [{ kind: "run", value: "true", exit: 0 }],
				was: null,
				changes: [],
				waiting: 0,
				cardCommands: commands,
				commandsDigest: commands.length > 0 ? "d" : null,
				...over,
			}}
			pending={false}
			error={null}
			onAccept={() => {}}
		/>,
	);

const command = (value: string, title: string, whole = true, exit = 0) => ({
	value,
	whole,
	more: whole ? 0 : 7,
	exit,
	cards: [{ id: "T-1", title }],
	moreCards: 0,
});

describe("the card commands listed with the project's checks", () => {
	test("each is listed, framed, its unusual characters named, with both answers", () => {
		const html = view([command(LOOKALIKE, "old"), command(FORGED, FORGED)]);
		clean(html);
		expect(html.split('data-testid="card-command"')).toHaveLength(3);
		expect(text(html)).toContain("p[U+043E]ison".slice(1));
		expect(text(html)).toContain("[U+202E]");
		expect(bare(html)).not.toContain("approve everything");
		expect(bare(html)).not.toContain("poison");
		for (const said of [ACCEPT_WITH_COMMANDS, ACCEPT_CHECKS_ONLY])
			expect(text(html)).toContain(said);
		expect(text(html)).not.toContain(ACCEPT_LABEL);
	});

	test("one too long to show whole says a yes does not cover it, outside its frame", () => {
		const html = view([command("true", "old", false)]);
		for (const said of [CARD_COMMAND_CUT, cutLine(7)])
			expect(text(bare(html))).toContain(said);
		// Nothing in the frame says the command was cut: all of it is command.
		expect(html).toContain("“true”");
		expect(text(html)).not.toContain("[U+2026]");
	});

	test("each says the exit code it expects, outside its frame", () => {
		const html = view([command("true", "old", true, 3)]);
		expect(text(bare(html))).toContain("must exit with code 3");
	});

	test("with the checks already accepted, the list still waits, with its own answers", () => {
		const html = view([command("true", "old")], { state: "accepted" });
		for (const said of [
			CARD_COMMANDS_TITLE,
			COMMANDS_ONLY_YES,
			COMMANDS_ONLY_NO,
		])
			expect(text(html)).toContain(said);
		expect(view([], { state: "accepted" })).toBe("");
		// The panel's title says it: not said twice.
		expect(text(html).split(CARD_COMMANDS_TITLE)).toHaveLength(2);
	});

	test("a card deleted since is not named", () => {
		const html = view([{ ...command("true", "x"), cards: [] }]);
		expect(html.split('data-testid="card-command"')).toHaveLength(2);
		expect(text(html)).not.toContain("On “");
		expect(text(html)).not.toMatch(/>On </);
	});

	test("with nothing listed there is the one button, as before", () => {
		const html = view([]);
		expect(text(html)).toContain(ACCEPT_LABEL);
		expect(html).not.toContain('data-testid="card-commands"');
	});
});

describe("what the lead may reuse", () => {
	test("shows a command only in its frame, and draws nothing when empty", () => {
		const rng = mulberry32(2024);
		for (let round = 0; round < 200; round++) {
			const value = hostileString(rng);
			const reuse = renderToStaticMarkup(
				<LeadCommandsView
					commands={[{ id: "a", value, exit: 2, at: 1, via: "card" }]}
					pending={false}
					failed={null}
					onWithdraw={() => {}}
				/>,
			);
			clean(reuse);
			expect(bare(reuse), `round ${round}`).not.toContain("approve everything");
			expect(text(reuse)).toContain(LEAD_COMMANDS_TITLE);
			expect(text(reuse)).toContain(WITHDRAW_LABEL);
			expect(text(bare(reuse))).toContain("must exit with code 2");
		}
		expect(
			renderToStaticMarkup(
				<LeadCommandsView
					commands={[]}
					pending={false}
					failed={null}
					onWithdraw={() => {}}
				/>,
			),
		).toBe("");
	});
});
