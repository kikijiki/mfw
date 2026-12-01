import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { acknowledgementOf, PagedDiffView } from "./ChangeFiles";
import { decisionFor } from "./DecisionBar";

describe("a file read in parts", () => {
	const part = (page: number) =>
		renderToStaticMarkup(
			createElement(PagedDiffView, {
				path: "install.sh",
				page,
				pages: 3,
				text: "+echo one\n+echo two\n",
				onPage: () => {},
			}),
		);
	const off = (html: string, label: string) =>
		new RegExp(`<button[^>]*disabled=""[^>]*>${label}<`).test(html);

	test("says which part it is of how many, and reaches every one", () => {
		const first = part(0);
		expect(first).toContain("“install.sh”");
		expect(first).toContain("Part 1 of 3");
		expect(first).toContain("nothing is left out");
		expect(first).toContain("+echo two");
		expect(off(first, "Previous part")).toBe(true);
		expect(off(first, "Next part")).toBe(false);
		expect(off(first, "Last")).toBe(false);
		const last = part(2);
		expect(off(last, "Next part")).toBe(true);
		expect(off(last, "First")).toBe(false);
	});
});

describe("an acknowledgement", () => {
	const files = (...keys: string[]) => keys.map((key) => ({ key })) as never;

	test("covers these files of this commit, and no others", () => {
		const made = acknowledgementOf("c1", files("aa", "bb"));
		expect(acknowledgementOf("c1", files("aa", "bb"))).toBe(made);
		expect(acknowledgementOf("c2", files("aa", "bb"))).not.toBe(made);
		expect(acknowledgementOf("c1", files("aa"))).not.toBe(made);
		expect(acknowledgementOf("c1", files("aa", "bb", "cc"))).not.toBe(made);
	});

	test("is asked before Approve is on, and Reject never waits for it", () => {
		const change = { state: "read", commit: "c1", moved: false } as const;
		expect(decisionFor("review", null, change, true)).toMatchObject({
			approve: "off",
			reject: "on",
		});
		expect(decisionFor("review", null, change, false).approve).toBe("on");
	});
});
