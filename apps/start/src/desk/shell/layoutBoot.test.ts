import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { LEAN_KEY, resolveLean } from "./layout";
import { layoutBootScript } from "./layoutBoot";
import { screenOf } from "./screen";
import { LEAD_WIDTH_KEY, leadWidth, parseLeadFraction } from "./split";

/** Run the very string the page carries, against a page made of these. */
function boot({
	stored = {},
	path = "/p/harbor",
	width = 1440,
	broken = false,
}: {
	stored?: Record<string, string>;
	path?: string;
	width?: number;
	broken?: boolean;
} = {}) {
	const attrs: Record<string, string> = {};
	const style: Record<string, string> = {};
	const document = {
		documentElement: {
			setAttribute: (k: string, v: string) => {
				attrs[k] = v;
			},
			style: {
				setProperty: (k: string, v: string) => {
					style[k] = v;
				},
			},
		},
	};
	const localStorage = {
		getItem: (k: string) => {
			if (broken) throw new Error("blocked");
			return Object.hasOwn(stored, k) ? (stored[k] as string) : null;
		},
	};
	new Function(
		"document",
		"localStorage",
		"location",
		"innerWidth",
		layoutBootScript(),
	)(document, localStorage, { pathname: path }, width);
	return { attrs, style };
}

describe("the layout the page starts with", () => {
	test("nothing saved: nothing is set, and the stylesheet's own default paints", () => {
		expect(boot()).toEqual({ attrs: {}, style: {} });
	});

	test("a saved lean and a saved width are on <html> before the body is parsed", () => {
		expect(
			boot({ stored: { [LEAN_KEY]: "in", [LEAD_WIDTH_KEY]: "0.450000" } }),
		).toEqual({
			attrs: { "data-boot-lean": "in", "data-boot-split": "" },
			style: { "--dk-boot-share": "0.45" },
		});
		expect(boot({ stored: { [LEAN_KEY]: "out" } }).attrs).toEqual({});
	});

	test("a stored value is never trusted: only 'in' leans, only a share between 0 and 1 sizes", () => {
		for (const raw of [
			'"><img src=x onerror=alert(1)>',
			"0.5; background:url(javascript:alert(1))",
			"1px) 1fr; } body { display:none",
			"1",
			"0",
			"1.5",
			"-0.4",
			"520",
			"NaN",
			"Infinity",
			"0.4px",
			"var(--x)",
			`0.${"4".repeat(5000)}`,
			"0.0000000000000000000000",
		]) {
			expect(boot({ stored: { [LEAD_WIDTH_KEY]: raw } })).toEqual({
				attrs: {},
				style: {},
			});
			expect(parseLeadFraction(raw)).toBeNull();
		}
		for (const raw of ["IN", "true", "in ", "yes", "<in>"])
			expect(boot({ stored: { [LEAN_KEY]: raw } }).attrs).toEqual({});
	});

	test("what is written is the number, never the stored string", () => {
		expect(boot({ stored: { [LEAD_WIDTH_KEY]: ".500000" } }).style).toEqual({
			"--dk-boot-share": "0.5",
		});
	});

	test("blocked storage is never a crash", () => {
		expect(() => boot({ broken: true })).not.toThrow();
		expect(boot({ broken: true, path: "/p/harbor/runs/r1" }).attrs).toEqual({
			"data-boot-lean": "in",
		});
	});

	test("the automatic lean is the app's own rule, on every kind of address", () => {
		const paths = [
			"/",
			"/p/harbor",
			"/p/harbor/board",
			"/p/harbor/tasks/H-1",
			"/p/harbor/runs/r1",
			"/p/harbor/review/H-1",
			"/p/harbor/n/group:g1",
			"/p/harbor/n/group%3Ag1",
			"/p/harbor/n/run:r1",
			"/p/harbor/n/sub:r1/c2",
			"/p/harbor/n/decision:3",
			"/p/harbor/n/brain",
			"/p/harbor/docs/runs/x",
			"/p/harbor/repo/review/x",
			"/p/runs",
			"/p/review",
			"/settings",
			"/fleet",
		];
		for (const path of paths)
			for (const width of [1280, 1599, 1600, 1920])
				for (const choice of ["auto", "in", "out"] as const) {
					const want = resolveLean({
						choice,
						kind: screenOf(path).kind,
						width,
					});
					const got = boot({
						path,
						width,
						stored: choice === "auto" ? {} : { [LEAN_KEY]: choice },
					}).attrs["data-boot-lean"];
					expect(`${path} ${width} ${choice} ${got === "in"}`).toBe(
						`${path} ${width} ${choice} ${want}`,
					);
				}
	});

	test("it is a constant: no request data is interpolated, and it cannot close its own element", () => {
		expect(layoutBootScript()).toBe(layoutBootScript());
		expect(layoutBootScript()).not.toMatch(/<\/script/i);
	});
});

describe("the stylesheet draws what the script set, with the app's own arithmetic", () => {
	const css = readFileSync(join(import.meta.dir, "shell.css"), "utf8");
	const rule = (selector: string) => {
		const from = css.indexOf(selector);
		return css.slice(from, css.indexOf("}", from)).replace(/\s+/g, " ");
	};

	test("the saved share of this window, between 300px and what the window allows", () => {
		expect(rule("html[data-boot-split] .dk-desk__main")).toContain(
			"max( 300px, min( round(nearest, var(--dk-boot-share) * 100vw, 1px), round(down, min(60vw, 100vw - 570px), 1px) ) ) 1fr",
		);
		for (let w = 871; w <= 2600; w += 7)
			for (const share of [0.1, 0.2345, 0.41, 0.5, 0.6, 0.9]) {
				const styled = Math.max(
					300,
					Math.min(
						Math.round(share * w),
						Math.floor(Math.min(0.6 * w, w - 570)),
					),
				);
				expect(styled).toBe(leadWidth(share, w));
			}
	});

	test("leaning in is the same 300px preset, and comes after the saved width so it wins", () => {
		expect(rule("html[data-boot-lean] .dk-desk__main")).toContain(
			"grid-template-columns: 300px 1fr; --dk-gap: 22px",
		);
		expect(css.indexOf("html[data-boot-lean] .dk-desk__main")).toBeGreaterThan(
			css.indexOf("html[data-boot-split] .dk-desk__main"),
		);
	});

	test("every rule that leaning in changes, the first paint changes too", () => {
		for (const file of ["shell.css", "../lead/lead.css"]) {
			const text = readFileSync(join(import.meta.dir, file), "utf8");
			const live = [
				...text.matchAll(/\.dk-desk\[data-lean="true"\] ([^,{]+?)\s*[,{]/g),
			].map((m) => (m[1] ?? "").trim());
			for (const target of live)
				expect(
					`${file}: ${target} ${text.includes(`html[data-boot-lean] ${target}`)}`,
				).toBe(`${file}: ${target} true`);
		}
	});
});
