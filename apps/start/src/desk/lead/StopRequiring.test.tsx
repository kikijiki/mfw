import { describe, expect, test } from "bun:test";
import type { RedFor } from "@mfw/daemon/inbox";
import { renderToString } from "react-dom/server";

import {
	placeCount,
	STOP_AFTER,
	STOP_CONFIRM,
	STOP_EARLIER,
	STOP_LABEL,
	STOP_LOOKING,
	STOP_NOT_YET,
	STOP_ONLY,
	StopRequiringView,
	type StopView,
} from "./StopRequiring";

const COMMAND = `bun test --filter "a|b" && test ! -e 'poison file'; echo ${"x".repeat(900)}`;
const ITEMS: RedFor[] = [
	{
		key: "a",
		lines: [{ kind: "run", value: COMMAND, exit: 3 }],
		earlier: null,
	},
];

/** 46 tasks, one card that cannot be read, a definition and the project. */
const MANY: StopView = {
	key: "a",
	lines: ITEMS[0]?.lines ?? [],
	earlier: null,
	others: 0,
	places: {
		project: true,
		tasks: Array.from({ length: 46 }, (_, i) => ({
			id: `H-${i}`,
			title: `holder ${i}`,
			status: i === 0 ? "archived" : "done",
		})),
		unreadable: [{ id: "H-99", file: "H-99-broken.md" }],
		definitions: [
			{
				id: "recurring:lifetime:nightly",
				kind: "lifetime",
				defId: "nightly",
				title: "Nightly upkeep",
				listed: true,
			},
		],
	},
};

const draw = (over: Partial<Parameters<typeof StopRequiringView>[0]> = {}) =>
	renderToString(
		<StopRequiringView
			items={ITEMS}
			open={null}
			view={undefined}
			pending={false}
			failed={null}
			offline={false}
			onOpen={() => {}}
			onConfirm={() => {}}
			{...over}
		/>,
	);

const text = (html: string) =>
	html
		.replaceAll("<!-- -->", "")
		.replace(/<[^>]*>/g, " ")
		.replaceAll("&quot;", '"')
		.replaceAll("&amp;", "&")
		.replaceAll("&#x27;", "'")
		.replace(/\s+/g, " ");

describe("stop requiring a check, on the red branch's note", () => {
	test("shows the whole command with its exit code, and offers the one action", () => {
		const seen = text(draw());
		expect(seen).toContain(`“${COMMAND.replace(/\s+/g, " ")}”`);
		expect(seen).toContain("It must exit with code 3.");
		expect(seen).toContain(STOP_LABEL);
		expect(seen).not.toContain(STOP_CONFIRM);
	});

	test("before it can be confirmed, it names every place and counts them all", () => {
		expect(text(draw({ open: "a" }))).toContain(STOP_LOOKING);
		expect(draw({ open: "a" })).toMatch(/<button[^>]*disabled=""[^>]*>Confirm/);
		const seen = text(draw({ open: "a", view: MANY }));
		expect(placeCount(MANY.places as never)).toBe(49);
		expect(seen).toContain("Stopping it ends it in 49 places:");
		expect(seen).toContain("46 tasks.");
		for (let i = 0; i < 46; i++) expect(seen).toContain(`“holder ${i}”`);
		expect(seen).toContain("“holder 0” , archived");
		expect(seen).toContain("1 card that cannot be read");
		expect(seen).toContain("“H-99-broken.md”");
		expect(seen).toContain("1 recurring definition.");
		expect(seen).toContain("“Nightly upkeep”");
		expect(seen).toContain("The project’s checks:");
		expect(seen).toContain(STOP_ONLY);
		expect(seen).toContain(STOP_AFTER);
		expect(seen).toContain("the pause ends at once");
		expect(seen).toContain(STOP_CONFIRM);
	});

	test("one of a kind is spoken of as one", () => {
		const one: StopView = {
			...MANY,
			places: {
				project: false,
				tasks: MANY.places?.tasks.slice(0, 1) ?? [],
				unreadable: MANY.places?.unreadable ?? [],
				definitions: MANY.places?.definitions ?? [],
			},
		};
		const seen = text(draw({ open: "a", view: one }));
		expect(seen).toContain(
			"1 task. Its card, and what you accepted for it, are rewritten without it:",
		);
		expect(seen).toContain(
			"1 card that cannot be read, which may list it. It is not written, and goes without it until you write its checks here:",
		);
		expect(seen).toContain(
			"1 recurring definition. Its file is not written; the tasks made from it go without it:",
		);
		const both = text(draw({ open: "a", view: MANY }));
		expect(both).toContain(
			"46 tasks. Their cards, and what you accepted for them, are rewritten without it:",
		);
		expect(
			text(
				draw({
					open: "a",
					view: {
						...MANY,
						places: {
							project: false,
							tasks: [],
							unreadable: [
								{ id: "H-98", file: "H-98.md" },
								{ id: "H-99", file: "H-99.md" },
							],
							definitions: [],
						},
					},
				}),
			),
		).toContain(
			"2 cards that cannot be read, which may list it. They are not written, and go without it until you write their checks here:",
		);
	});

	test("with something else red too, it says the branch stays red", () => {
		expect(text(draw({ open: "a", view: { ...MANY, others: 2 } }))).toContain(
			"The branch stays red for 2 other things it is red for.",
		);
	});

	test("an earlier version's row says it cannot be run, and offline nothing can be pressed", () => {
		const row = {
			key: "a",
			lines: [],
			earlier: { title: "the holder", detail: "run: make gone", unfound: true },
		};
		// Before a sweep has looked for it, nothing offers to stop it.
		const early = text(
			draw({
				items: [{ ...row, earlier: { ...row.earlier, unfound: false } }],
			}),
		);
		expect(early).toContain(STOP_NOT_YET);
		expect(early).not.toContain(STOP_LABEL);
		const seen = text(
			draw({
				items: [row],
				open: "a",
				view: { ...MANY, places: null, lines: [] },
			}),
		);
		expect(seen).toContain("“run: make gone”");
		expect(seen).toContain(STOP_EARLIER);
		expect(draw({ offline: true })).toMatch(/<button[^>]*disabled=""/);
	});
});
