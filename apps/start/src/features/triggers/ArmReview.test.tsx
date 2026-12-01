import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { INVISIBLE } from "@mfw/daemon/lead/invisible";
import { renderToStaticMarkup } from "react-dom/server";

import { DefinitionReview, PinReview } from "./ArmReview";

/**
 * Arming a trigger approves a definition and the files it runs, both of which an
 * agent can have written. What is approved has to be what is read: a hidden or
 * reordering character is written out where it stands, never obeyed.
 */

const RLO = "‮";
const HOSTILE: [string, string][] = [
	[`run: safe${RLO}txt.sh`, "⟨U+202E⟩"],
	["run: invoice⁧⁩fdp.sh", "⟨U+2067⟩"],
	["run: zero​width", "⟨U+200B⟩"],
	["run: a\u001B[31mred", "⟨U+001B⟩"],
	["run: no break", "⟨U+00A0⟩"],
	["<img src=x onerror=alert(1)>‭", "⟨U+202D⟩"],
];

function clean(html: string, mark: string) {
	const unseen = Array.from(html).filter(
		(c) => c !== "\n" && c !== "\t" && INVISIBLE.test(c),
	);
	expect(unseen).toEqual([]);
	expect(html).not.toContain("<img");
	expect(html).toContain(mark);
	expect(html).toContain("<bdo");
}

const pin = (text: string) => ({
	ok: true as const,
	digest: "d".repeat(64),
	commit: "c".repeat(40),
	tree: null,
	files: [{ path: `scripts/${text}`, sha256: "a".repeat(64), role: "entry" }],
	external: [{ path: `/bin/${text}`, real: `/real/${text}` }],
	tools: [`tool ${text}`],
	mayChange: [`docs/${text}`],
});

describe("what arming a trigger shows", () => {
	test.each(HOSTILE)("a first approval's whole definition %#", (text, mark) => {
		clean(
			renderToStaticMarkup(
				<DefinitionReview current={`on: push\n${text}\n`} />,
			),
			mark,
		);
	});

	test.each(HOSTILE)("a changed definition's diff %#", (text, mark) => {
		clean(
			renderToStaticMarkup(
				<DefinitionReview
					approved={"on: push\nrun: ok\n"}
					current={`on: push\n${text}\n`}
				/>,
			),
			mark,
		);
	});

	test.each(HOSTILE)("the files it pins %#", (text, mark) => {
		clean(renderToStaticMarkup(<PinReview pin={pin(text)} />), mark);
		clean(
			renderToStaticMarkup(
				<PinReview
					pin={{ ok: false, reason: `no file ${text}`, fix: `add ${text}` }}
				/>,
			),
			mark,
		);
	});

	test("a definition that lost only its last line break is not called unchanged", () => {
		const html = renderToStaticMarkup(
			<DefinitionReview approved={"run: ok\n"} current={"run: ok"} />,
		);
		expect(html).not.toContain("No definition changes");
		expect(html).toContain("no line break at the end");
	});

	test("the dialog draws its definition and pin through these", () => {
		const page = readFileSync(
			join(import.meta.dir, "TriggersPage.tsx"),
			"utf8",
		);
		expect(page).toContain("<DefinitionReview");
		expect(page).toContain("<PinReview");
		expect(page).not.toContain("{current}</pre>");
		expect(page).not.toContain("{file.path}");
	});
});
