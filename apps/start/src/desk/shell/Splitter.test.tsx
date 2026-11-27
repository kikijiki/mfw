import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToString } from "react-dom/server";
import { SPLITTER_LABEL, Splitter } from "./Splitter";
import { LEAD_WIDTH_KEY, leadWidth, readLeadFraction } from "./split";
import { testSplit } from "./testing";
import type { DeskSplit } from "./useDeskLayout";

const html = (
	over: Partial<DeskSplit> = {},
	opts: { lean?: boolean; phone?: boolean } = {},
) =>
	renderToString(
		<Splitter
			layout={{
				lean: opts.lean ?? false,
				phone: opts.phone ?? false,
				split: testSplit(over),
			}}
			controls="dk-lead-pane"
		/>,
	);
const attr = (markup: string, name: string) =>
	new RegExp(`\\s${name}="([^"]*)"`).exec(markup)?.[1];

describe("the divider's semantics, as the server renders it", () => {
	test("a focusable vertical separator with its name, its value and its range", () => {
		const out = html({ sitting: 520, min: 300, max: 864 });
		expect(attr(out, "role")).toBe("separator");
		expect(attr(out, "aria-orientation")).toBe("vertical");
		expect(attr(out, "aria-label")).toBe(SPLITTER_LABEL);
		expect(SPLITTER_LABEL).toBe("Resize the conversation and the screen");
		expect(attr(out, "aria-controls")).toBe("dk-lead-pane");
		expect(attr(out, "aria-valuenow")).toBe("520");
		expect(attr(out, "aria-valuemin")).toBe("300");
		expect(attr(out, "aria-valuemax")).toBe("864");
		expect(attr(out, "aria-valuetext")).toBe("Conversation 520 pixels wide");
		expect(attr(out, "tabindex")).toBe("0");
		expect(out).not.toContain("aria-disabled");
		expect(out).not.toContain("title=");
	});

	test("leaning in, its value is the 300px preset, not the saved width", () => {
		const out = html({ sitting: 700 }, { lean: true });
		expect(attr(out, "aria-valuenow")).toBe("300");
	});

	test("with no room to move it is disabled: no tab stop and no value", () => {
		const out = html({ enabled: false, max: 300 });
		expect(attr(out, "aria-disabled")).toBe("true");
		expect(attr(out, "aria-label")).toBe(SPLITTER_LABEL);
		expect(out).not.toContain("tabindex");
		expect(out).not.toContain("aria-value");
	});

	test("the phone has none", () => {
		expect(html({}, { phone: true })).toBe("");
	});
});

describe("what a stored width can put in the page", () => {
	test("hostile storage reaches neither the markup nor the width", () => {
		for (const raw of [
			'"><img src=x onerror=alert(1)>',
			"0.5; background:url(javascript:alert(1))",
			"merged ‮ verified",
			"9".repeat(400),
		]) {
			const fraction = readLeadFraction({
				getItem: (k) => (k === LEAD_WIDTH_KEY ? raw : null),
				setItem: () => {},
				removeItem: () => {},
			});
			expect(fraction).toBeNull();
			const out = html({ sitting: leadWidth(fraction, 1440) });
			expect(out).not.toMatch(/<img|onerror|javascript|merged|verified|‮/);
			expect(attr(out, "aria-valuenow")).toBe("567");
		}
	});
});

describe("the divider's stylesheet", () => {
	const css = readFileSync(join(import.meta.dir, "shell.css"), "utf8");
	const rule = (selector: string) =>
		css
			.slice(css.indexOf(`\n${selector} {`))
			.slice(0, css.slice(css.indexOf(`\n${selector} {`)).indexOf("}") + 1);

	test("a 12px target that never scrolls the page under a finger", () => {
		const split = rule(".dk-split");
		expect(split).toContain("width: 12px");
		expect(split).toContain("cursor: col-resize");
		expect(split).toContain("touch-action: none");
		// both grid lines: with one, the divider was drawn past the window's right edge (found in a browser)
		expect(split).toContain("grid-column: 1 / 2;");
		// only the divider takes the gesture: nothing else on the desk gives up scrolling
		expect(css.match(/touch-action/g)).toHaveLength(1);
	});

	test("the only easing is 120ms, switched on for lean and reset, off while dragging and under reduced motion", () => {
		expect(css).toMatch(
			/\.dk-desk\[data-ease\]:not\(\[data-resizing\]\) \.dk-desk__main \{\s*transition: grid-template-columns 120ms ease;/,
		);
		expect(css.match(/transition:[^;]*grid-template-columns/g)).toHaveLength(1);
		expect(css).toMatch(
			/prefers-reduced-motion: reduce\) \{\s*:root:not\(\[data-motion="full"\]\) \.dk-desk\[data-ease\] \.dk-desk__main \{\s*transition: none;/,
		);
		expect(css).toMatch(
			/:root\[data-motion="reduce"\] \.dk-desk\[data-ease\] \.dk-desk__main \{\s*transition: none;/,
		);
	});

	test("leaning in overrides the owner's width, and the phone hides the divider", () => {
		expect(css).toMatch(
			/\.dk-desk\[data-split="set"\]\[data-lean="false"\] \.dk-desk__main \{\s*grid-template-columns: var\(--dk-lead-w\) 1fr;/,
		);
		const phone = css.slice(css.indexOf("@media (max-width: 820px)"));
		expect(phone).toMatch(/\.dk-split \{\s*display: none;/);
	});
});
