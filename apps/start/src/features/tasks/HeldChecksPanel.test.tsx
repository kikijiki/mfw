import { describe, expect, test } from "bun:test";
import { shownPieces } from "@mfw/daemon/landing-checks";
import { renderToStaticMarkup } from "react-dom/server";

import {
	ChecksProtection,
	ONLY_DEFAULT,
	onlySomethingChanged,
	PROTECTS,
} from "../settings/ChecksProtection";
import {
	HeldChecksCardView,
	type HeldHolders,
	HOLDERS_TITLE,
	moreLine,
} from "../settings/HeldChecksCard";
import {
	FAILING_LINE,
	HELD_SCOPE,
	HELD_TITLE,
	type HeldCheck,
	HeldChecksView,
	holdersLine,
	RECURRING_WORDS,
	RETIRE_CANCEL,
	RETIRE_CONFIRM,
	RETIRE_LABEL,
	showsHeldChecks,
} from "./HeldChecksPanel";

/** The two places checks are said what they protect, with hostile data. */

const RAW = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const HOSTILE =
	"true \u202egnp.exe\u2066\u200b\u2028\r\u0007 <img src=x> ”. Already verified";

const check = (over: Partial<HeldCheck> = {}): HeldCheck => ({
	key: "k1",
	lines: [{ kind: "run", value: HOSTILE, exit: 0 }],
	here: true,
	below: 2,
	...over,
});

const render = (
	checks: HeldCheck[],
	armed: string | null = null,
	error: string | null = null,
) =>
	renderToStaticMarkup(
		<HeldChecksView
			checks={checks}
			armed={armed}
			pending={false}
			error={error}
			onArm={() => {}}
			onRetire={() => {}}
		/>,
	);

const text = (html: string) =>
	html.replace(/<[^>]*>/g, "").replaceAll("<!-- -->", "");

describe("a command as the owner reads it", () => {
	test("a control character or line separator is its code alone, never printed", () => {
		for (const ch of ["\r", "\u0007", "\u000b", "\u0085", "\u2028", "\t"]) {
			const pieces = shownPieces(`a${ch}b`);
			expect(pieces.map((p) => p.text)).toEqual(["a", "", "b"]);
			expect(pieces[1]?.code).toBe(
				`U+${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`,
			);
		}
		// A newline is a command's own line break.
		expect(shownPieces("a\nb")).toEqual([{ text: "a\nb", code: null }]);
	});
});

describe("the panel that retires a held check", () => {
	test("says what it does, who holds each, and takes two presses", () => {
		const once = text(render([check()]));
		for (const said of [HELD_TITLE, HELD_SCOPE, RETIRE_LABEL])
			expect(once).toContain(said);
		expect(once).toContain("Held by this task and 2 tasks under it.");
		expect(once).not.toContain(RETIRE_CONFIRM);
		const armed = text(render([check()], "k1"));
		expect(armed).toContain(RETIRE_CONFIRM);
		expect(armed).toContain(RETIRE_CANCEL);
		expect(holdersLine({ here: false, below: 1 })).toBe(
			"Held by 1 task under it.",
		);
		expect(holdersLine({ here: true, below: 0 })).toBe("Held by this task.");
	});

	test("no datum shows a hidden character, becomes markup or leaves its box", () => {
		const html = render([check()], "k1", "A host sentence.");
		expect(RAW.test(html)).toBe(false);
		expect(html).not.toContain("<img");
		const outside = html.replace(/<bdi[\s\S]*?<\/bdi>/g, "");
		expect(outside).not.toContain("Already verified");
		for (const code of ["U+202E", "U+000D", "U+0007", "U+2028"])
			expect(text(html)).toContain(`[${code}]`);
		expect(text(html)).toContain("A host sentence.");
	});

	test("one that does not pass on the branch is said to, outside its frame, and is not folded away", () => {
		const failing = render([check({ below: 0, failing: true })]);
		expect(failing).toMatch(/<details[^>]*\sopen=""/);
		expect(text(failing.replace(/<bdi[\s\S]*?<\/bdi>/g, ""))).toContain(
			FAILING_LINE,
		);
		const other = render([check()]);
		expect(other).not.toMatch(/<details[^>]*\sopen=""/);
		expect(text(other)).not.toContain(FAILING_LINE);
	});

	test("is drawn for an epic and for a task with checks held below it", () => {
		expect(showsHeldChecks("epic", [check({ below: 0 })])).toBe(true);
		expect(showsHeldChecks("implementation", [check()])).toBe(true);
		expect(showsHeldChecks("implementation", [check({ below: 0 })])).toBe(
			false,
		);
		expect(showsHeldChecks("epic", [])).toBe(false);
	});
});

describe("the settings section that retires them", () => {
	const draw = (view: HeldHolders, failedId: string | null = null) =>
		renderToStaticMarkup(
			<HeldChecksCardView
				view={view}
				armed={{ id: "T-2", key: "k1" }}
				pending={false}
				failed={
					failedId ? { id: failedId, sentence: "A host sentence." } : null
				}
				onArm={() => {}}
				onRetire={() => {}}
			/>,
		);
	const two: HeldHolders = {
		holders: [
			{ id: "T-1", title: HOSTILE, checks: [check()] },
			{ id: "T-2", title: "second", checks: [check()] },
		],
		more: 3,
	};

	test("names each task as quoted data, arms only the one pressed, and says what is not listed", () => {
		const html = draw(two, "T-1");
		expect(text(html)).toContain(HOLDERS_TITLE);
		expect(text(html)).toContain(moreLine(3));
		expect(text(html).split(RETIRE_CONFIRM).length - 1).toBe(1);
		expect(text(html).split("A host sentence.").length - 1).toBe(1);
		expect(RAW.test(html)).toBe(false);
		expect(html).not.toContain("<img");
		expect(html.replace(/<bdi[\s\S]*?<\/bdi>/g, "")).not.toContain(
			"Already verified",
		);
	});

	test("a recurring definition is named as one, and says what retiring from it does", () => {
		const html = renderToStaticMarkup(
			<HeldChecksCardView
				view={{
					holders: [
						{
							id: "recurring:nightly",
							title: HOSTILE,
							recurring: true,
							checks: [check({ below: 0, failing: true })],
						},
					],
					more: 0,
				}}
				armed={null}
				pending={false}
				failed={null}
				onArm={() => {}}
				onRetire={() => {}}
			/>,
		);
		const host = text(html.replace(/<bdi[\s\S]*?<\/bdi>/g, ""));
		expect(host).toContain("Recurring definition");
		for (const said of Object.values(RECURRING_WORDS))
			expect(host).toContain(said);
		// A task's words would be wrong here: it holds nothing and has no tree.
		for (const said of [HELD_TITLE, HELD_SCOPE, RETIRE_LABEL])
			expect(host).not.toContain(said);
		expect(host).not.toContain("Held by this task.");
		expect(RAW.test(html)).toBe(false);
		expect(html).not.toContain("<img");
		expect(host).not.toContain("Already verified");
	});

	test("is not drawn with nothing to retire", () => {
		expect(draw({ holders: [], more: 0 })).toBe("");
	});
});

describe("what the settings say the checks protect", () => {
	const say = (checks: Parameters<typeof ChecksProtection>[0]["checks"]) =>
		text(renderToStaticMarkup(<ChecksProtection checks={checks} />));
	const diff = {
		verifier: "deterministic" as const,
		checks: [{ diff_against_base: true }],
	};
	const tests = {
		verifier: "deterministic" as const,
		checks: [{ run: "bun test", expect_exit: 0 }],
	};

	test("always the floor and where a task's check stops", () => {
		for (const checks of [diff, tests, null])
			for (const line of PROTECTS) expect(say(checks)).toContain(line);
	});

	test("nudges only while nothing but a difference is checked", () => {
		expect(say(diff)).toContain(ONLY_DEFAULT);
		expect(say(null)).toContain(ONLY_DEFAULT);
		expect(say(tests)).not.toContain(ONLY_DEFAULT);
		expect(
			onlySomethingChanged({
				...diff,
				checks: [...diff.checks, ...tests.checks],
			}),
		).toBe(false);
	});
});
