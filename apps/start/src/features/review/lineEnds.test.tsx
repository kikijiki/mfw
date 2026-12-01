import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { PagedDiffView } from "./ChangeFiles";
import { DiffView } from "./DiffView";
import { countChanges, diffLines } from "./diff";

/** How the ends of lines are shown: never hidden, and said once, not on each. */

const noop = () => {};
const draw = (oldText: string, newText: string, unified = true) =>
	renderToStaticMarkup(
		<DiffView
			file={{
				path: "a.txt",
				status: "modified",
				oldText,
				newText,
				binary: false,
			}}
			comments={[]}
			unified={unified}
			onAdd={noop}
			onResolve={noop}
			onRemove={noop}
		/>,
	);
const words = (html: string) => html.replace(/<[^>]*>/g, "");
const count = (html: string, of: string) => html.split(of).length - 1;

const END = "no line break at the end";

describe("a final line break", () => {
	test.each([
		["removed", "one\ntwo\n", "one\ntwo"],
		["added", "one\ntwo", "one\ntwo\n"],
	])("%s is a changed line, as git counts it", (_how, before, after) => {
		expect(countChanges(diffLines(before, after))).toEqual({
			added: 1,
			removed: 1,
		});
		for (const unified of [true, false]) {
			const said = words(draw(before, after, unified));
			expect(said).not.toContain("No textual change");
			expect(said).toContain("+1");
			expect(count(said, END)).toBe(1);
		}
	});

	test("missing on both sides is no change", () => {
		expect(countChanges(diffLines("one\ntwo", "one\ntwo"))).toEqual({
			added: 0,
			removed: 0,
		});
	});

	test("a line added after one that lacked it counts as git does", () => {
		expect(countChanges(diffLines("one", "one\ntwo\n"))).toEqual({
			added: 2,
			removed: 1,
		});
	});

	test("files that end properly say nothing", () => {
		expect(words(draw("one\n", "two\n"))).not.toContain(END);
	});
});

describe("CRLF line endings", () => {
	const CR = "⟨U+000D⟩";

	test("on every line of both sides are said once, and not drawn on each", () => {
		const said = words(draw("a\r\nb\r\nc\r\n", "a\r\nB\r\nc\r\n"));
		expect(count(said, "CRLF")).toBe(1);
		expect(said).toContain("Every line ends with CRLF");
		expect(said).not.toContain(CR);
	});

	test("a new file of them says so", () => {
		const said = words(draw("", "a\r\nb\r\n"));
		expect(said).toContain("Every line ends with CRLF");
		expect(said).not.toContain(CR);
	});

	test("a carriage return anywhere else is still written out", () => {
		const said = words(draw("", "echo a\rrm -rf x\r\nb\r\n"));
		expect(count(said, CR)).toBe(1);
	});

	test.each([
		["from LF to CRLF", "a\nb\n", "a\r\nb\r\n"],
		["from CRLF to LF", "a\r\nb\r\n", "a\nb\n"],
	])("changed %s are said, and every changed line shows its own", (how, before, after) => {
		const said = words(draw(before, after));
		expect(said).toContain(`Line endings changed ${how}`);
		expect(count(said, CR)).toBe(2);
		expect(said).toContain("+2");
	});

	test("on some lines only are written out where they are", () => {
		const said = words(draw("", "a\r\nb\n"));
		expect(said).toContain("Some lines end with CRLF");
		expect(count(said, CR)).toBe(1);
	});

	const part = (text: string) =>
		words(
			renderToStaticMarkup(
				<PagedDiffView
					path="a.txt"
					page={0}
					pages={2}
					text={text}
					onPage={noop}
				/>,
			),
		);

	test("a part read of a long file says it once too", () => {
		const said = part("@@ -1,2 +1,2 @@\n a\r\n-b\r\n+c\r\n");
		expect(said).toContain("Every line in this part ends with CRLF");
		expect(said).not.toContain(CR);
		expect(count(part("+a\r\n+b\n"), CR)).toBe(1);
		expect(part("+a\n+b\n")).not.toContain("CRLF");
	});
});
