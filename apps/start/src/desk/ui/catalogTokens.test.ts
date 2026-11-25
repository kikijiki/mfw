import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PAIRS, ratio, TOKEN_ROWS, TYPE_SCALE } from "./catalogTokens";

const css = readFileSync(join(import.meta.dir, "tokens.css"), "utf8").replace(
	/\/\*[\s\S]*?\*\//g,
	"",
);
const block = (selector: string) => {
	const i = css.indexOf(`${selector} {`);
	return css.slice(i, css.indexOf("}", i));
};
const value = (scope: string, name: string) =>
	new RegExp(`--${name}:\\s*(#[0-9a-f]{6})`, "i").exec(scope)?.[1];

describe("the catalog's token table is tokens.css, not a copy that drifted", () => {
	const day = block(":root");
	const lamp = block(':root[data-light="lamp"]');
	test("every Daylight value is the token's", () => {
		for (const r of TOKEN_ROWS) expect(value(day, r.name)).toBe(r.day);
	});
	test("every Lamp value is the token's own, or Daylight's where Lamp does not change it", () => {
		for (const r of TOKEN_ROWS)
			expect(value(lamp, r.name) ?? value(day, r.name)).toBe(r.lamp);
	});
	test("the type scale is the declared scale", () => {
		for (const t of TYPE_SCALE)
			expect(new RegExp(`${t.token}:\\s*${t.px}px`).test(day)).toBe(true);
	});
});

describe("the documented pairs reach their ratio, in both lights", () => {
	for (const mode of ["day", "lamp"] as const)
		test(mode, () => {
			for (const p of PAIRS)
				expect(ratio(p, mode)).toBeGreaterThanOrEqual(p.min);
		});
});
