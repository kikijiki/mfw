import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The token contrast test. It reads `tokens.css` (nothing is duplicated here),
 * builds Daylight, Lamp and the meeting scope, and checks WCAG 2.x ratios for
 * every pair a component can draw: 4.5:1 for text, 3:1 for the marks and
 * borders that identify a control and for the focus ring.
 */

const HERE = import.meta.dir;
const css = (name: string) => readFileSync(join(HERE, name), "utf8");

type Vars = Record<string, string>;

/** Declarations of every top-level rule whose selector list contains `selector`. */
function declarations(source: string, selector: string): Vars {
	const text = source.replace(/\/\*[\s\S]*?\*\//g, "");
	const out: Vars = {};
	for (const rule of text.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
		const selectors = (rule[1] ?? "").split(",").map((s) => s.trim());
		if (!selectors.includes(selector)) continue;
		for (const d of (rule[2] ?? "").matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) {
			out[d[1] as string] = (d[2] as string).trim();
		}
	}
	return out;
}

const tokens = css("tokens.css");
const base = declarations(tokens, ":root");
const lampOnly = declarations(tokens, ':root[data-light="lamp"]');
const meetingOnly = declarations(tokens, ".dk-meeting");
const paperRoles = declarations(tokens, ".dk-paper");
const chalkRoles = declarations(tokens, ".dk-chalk");

/** A scope's custom properties, with `var(--x)` resolved against the scope. */
function scope(...layers: Vars[]): Vars {
	const merged: Vars = Object.assign({}, ...layers);
	const resolve = (value: string, depth = 0): string => {
		if (depth > 8) throw new Error(`var() cycle at ${value}`);
		return value.replace(/var\((--[\w-]+)\)/g, (_m, name: string) => {
			const found = merged[name];
			if (found === undefined) throw new Error(`undefined token ${name}`);
			return resolve(found, depth + 1);
		});
	};
	return Object.fromEntries(
		Object.entries(merged).map(([k, v]) => [k, resolve(v)]),
	);
}

/** `#rgb`, `#rrggbb`, or `color-mix(in srgb, A p%, B)` over opaque colours. */
function rgb(value: string): [number, number, number] {
	const v = value.trim();
	const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(v);
	if (hex) {
		const h =
			(hex[1] as string).length === 3
				? (hex[1] as string).replace(/./g, "$&$&")
				: (hex[1] as string);
		const n = Number.parseInt(h, 16);
		return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
	}
	const mix = /^color-mix\(in srgb,\s*(.+?)\s+(\d+)%,\s*(.+)\)$/.exec(v);
	if (mix) {
		const p = Number(mix[2]) / 100;
		const a = rgb(mix[1] as string);
		const b = rgb(mix[3] as string);
		return [0, 1, 2].map(
			(i) => (a[i] as number) * p + (b[i] as number) * (1 - p),
		) as [number, number, number];
	}
	throw new Error(`not an opaque colour: ${value}`);
}

const channel = (c: number) => {
	const s = c / 255;
	return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
};
const luminance = ([r, g, b]: [number, number, number]) =>
	0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
export function contrast(a: string, b: string): number {
	const x = luminance(rgb(a));
	const y = luminance(rgb(b));
	return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

const THEMES: Record<string, Vars> = {
	Daylight: scope(base),
	Lamp: scope(base, lampOnly),
	"meeting over Daylight": scope(base, meetingOnly),
	"meeting over Lamp": scope(base, lampOnly, meetingOnly),
};

type Pair = readonly [fg: string, bg: string, min: number, what: string];

/** Text on the page and on paper (4.5), per theme that draws it. */
const PAPER_TEXT: Pair[] = [
	["ink", "room", 4.5, "text on the page"],
	["ink", "paper", 4.5, "text on a note"],
	["ink", "room2", 4.5, "text on hover or current"],
	["ink2", "room", 4.5, "secondary text"],
	["ink2", "paper", 4.5, "secondary text on a note"],
	["ink2", "room2", 4.5, "secondary text on hover"],
	["ink3", "room", 4.5, "placeholder and kicker on the page"],
	["ink3", "paper", 4.5, "placeholder and kicker on a note"],
	["warm", "room", 4.5, "needs-you text on the page"],
	["warm", "paper", 4.5, "needs-you text on a note"],
	["moss", "room", 4.5, "seen text on the page"],
	["moss", "paper", 4.5, "seen text on a note"],
	["sun-text", "room", 4.5, "alive text on the page"],
	["sun-text", "paper", 4.5, "alive text on a note"],
	["paper", "ink", 4.5, "text on a primary button"],
	["warm-fg", "warm", 4.5, "text on a danger button"],
	["sun-ink", "sun", 4.5, "the eyes on a face"],
];
/** Text on the screen (4.5). Meeting has no screen, so it is skipped there. */
const CHALK_TEXT: Pair[] = [
	["chalk", "board", 4.5, "text on the screen"],
	["chalk", "board2", 4.5, "text on hover"],
	["chalk2", "board", 4.5, "secondary text on the screen"],
	["chalk2", "board2", 4.5, "secondary text on hover"],
	["chalk3", "board", 4.5, "ids, placeholders, comments on the screen"],
	["warm-b", "board", 4.5, "needs-you text on the screen"],
	["warm-b", "board2", 4.5, "needs-you text on hover"],
	["moss-b", "board", 4.5, "seen text on the screen"],
	["sun", "board", 4.5, "alive text on the screen"],
	["sun", "board2", 4.5, "alive text on hover"],
	["board", "chalk", 4.5, "text on a primary button on the screen"],
	["hl-k", "board", 4.5, "syntax: keyword"],
	["hl-s", "board", 4.5, "syntax: string"],
	["hl-n", "board", 4.5, "syntax: number"],
	["hl-c", "board", 4.5, "syntax: comment"],
];

describe("token contrast, text pairs", () => {
	for (const [name, vars] of Object.entries(THEMES)) {
		const meeting = name.startsWith("meeting");
		const pairs = meeting ? PAPER_TEXT : [...PAPER_TEXT, ...CHALK_TEXT];
		test(`${name}: ${pairs.length} pairs reach 4.5:1`, () => {
			const failures: string[] = [];
			for (const [fg, bg, min, what] of pairs) {
				const f = vars[`--${fg}`];
				const b = vars[`--${bg}`];
				if (f === undefined || b === undefined) {
					failures.push(`${fg}/${bg}: token missing (${what})`);
					continue;
				}
				const ratio = contrast(f, b);
				if (ratio < min) {
					failures.push(
						`${fg} ${f} on ${bg} ${b} = ${ratio.toFixed(2)} < ${min} (${what})`,
					);
				}
			}
			expect(failures).toEqual([]);
		});
	}
});

describe("surface roles (what components actually read)", () => {
	for (const [name, vars] of Object.entries(THEMES)) {
		const meeting = name.startsWith("meeting");
		const surfaces: [string, Vars][] = [["paper", paperRoles]];
		if (!meeting) surfaces.push(["chalk", chalkRoles]);
		for (const [surface, roles] of surfaces) {
			const s = scope(
				base,
				name.includes("Lamp") ? lampOnly : {},
				meeting ? meetingOnly : {},
				roles,
			);
			void vars;
			// A translucent field is read over the surface's own ground.
			const get = (r: string) =>
				(s[`--surf-${r}`] as string).replace(
					/transparent/g,
					s["--surf-ground"] as string,
				);
			test(`${name} on ${surface}`, () => {
				const text: [string, string, string][] = [
					["fg", "ground", "text"],
					["fg2", "ground", "secondary text"],
					["fg3", "ground", "placeholder"],
					["fg", "hover", "text on hover"],
					["fg2", "hover", "secondary text on hover"],
					["seen", "ground", "seen text"],
					["need", "ground", "needs-you text"],
					["alive", "ground", "alive text"],
					["prime-fg", "prime", "primary button"],
					["prime-fg", "prime-hover", "primary button on hover"],
					["need-fg", "need", "danger button"],
				];
				const marks: [string, string, string][] = [
					["edge", "ground", "control border on its surface"],
					["edge", "field", "control border against its own field"],
					["focus", "ground", "focus ring"],
				];
				const failures: string[] = [];
				for (const [fg, bg, what] of text) {
					const ratio = contrast(get(fg), get(bg));
					if (ratio < 4.5)
						failures.push(
							`${what}: ${fg} on ${bg} = ${ratio.toFixed(2)} < 4.5`,
						);
				}
				for (const [fg, bg, what] of marks) {
					const ratio = contrast(get(fg), get(bg));
					if (ratio < 3)
						failures.push(`${what}: ${fg} on ${bg} = ${ratio.toFixed(2)} < 3`);
				}
				// A field on the page itself (paper's field colour is the page).
				if (surface === "paper") {
					const page = contrast(get("edge"), s["--room"] as string);
					if (page < 3)
						failures.push(
							`control border on the page = ${page.toFixed(2)} < 3`,
						);
					const note = contrast(get("fg3"), get("field"));
					if (note < 4.5)
						failures.push(`placeholder on a field = ${note.toFixed(2)} < 4.5`);
				}
				expect(failures).toEqual([]);
			});
		}
	}
});

describe("token sets stay complete", () => {
	test("Lamp and meeting override only names Daylight declares", () => {
		for (const name of [
			...Object.keys(lampOnly),
			...Object.keys(meetingOnly),
		]) {
			expect(Object.hasOwn(base, name)).toBe(true);
		}
	});
	test("every surface role is declared for paper and chalk", () => {
		const roles = Object.keys(paperRoles).filter((k) =>
			k.startsWith("--surf-"),
		);
		expect(roles.length).toBeGreaterThan(10);
		for (const role of roles)
			expect(Object.hasOwn(chalkRoles, role)).toBe(true);
	});
	test("the colours the prototype names are all present", () => {
		for (const name of [
			"room",
			"room2",
			"paper",
			"ink",
			"ink2",
			"ink3",
			"line",
			"board",
			"board2",
			"chalk",
			"chalk2",
			"chalk3",
			"sun",
			"warm",
			"warm-b",
			"moss",
			"moss-b",
		]) {
			expect(Object.hasOwn(base, `--${name}`)).toBe(true);
			if (name !== "sun-ink")
				expect(Object.hasOwn(THEMES.Lamp as Vars, `--${name}`)).toBe(true);
		}
	});
});

describe("fonts", () => {
	const fonts = join(HERE, "../../../public/fonts");
	const faces = css("fonts.css");

	test("every file the stylesheet names is vendored, with its licence", () => {
		const files = [...faces.matchAll(/url\("\/fonts\/([^"]+)"\)/g)].map(
			(m) => m[1] as string,
		);
		expect(files.length).toBe(4);
		for (const f of files) expect(existsSync(join(fonts, f))).toBe(true);
		const present = readdirSync(fonts);
		expect(present.filter((f) => /^OFL-.*\.txt$/.test(f)).length).toBe(2);
		expect(readFileSync(join(fonts, "OFL-Libertinus.txt"), "utf8")).toContain(
			"SIL OPEN FONT LICENSE",
		);
		expect(readFileSync(join(fonts, "OFL-NotoSansMono.txt"), "utf8")).toContain(
			"SIL OPEN FONT LICENSE",
		);
	});
	test("no font from a non-OFL licence is vendored (the prototype's Pagella is GUST)", () => {
		for (const f of readdirSync(fonts)) expect(f).not.toMatch(/pagella/i);
		expect(faces).not.toMatch(/pagella/i);
	});
	test("fonts are same-origin only, with a system fallback stack", () => {
		expect(faces).not.toMatch(/url\(\s*["']?(https?:)?\/\//);
		expect(base["--font-text"]).toMatch(/^"Libertinus Serif",[\s\S]*\bserif$/);
		expect(base["--mono"]).toMatch(/^"Noto Sans Mono",[\s\S]*\bmonospace$/);
	});
});
