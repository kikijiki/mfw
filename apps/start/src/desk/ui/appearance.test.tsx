import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { renderToString } from "react-dom/server";
import {
	DENSITY_KEY,
	LIGHT_CHOICES,
	LIGHT_KEY,
	lightBootScript,
	parseLightChoice,
	resolveLight,
} from "./appearance";
import { BootScript } from "./BootScript";

describe("appearance", () => {
	test("System follows the OS; a choice wins", () => {
		expect(resolveLight("system", true)).toBe("lamp");
		expect(resolveLight("system", false)).toBe("day");
		expect(resolveLight("day", true)).toBe("day");
		expect(resolveLight("lamp", false)).toBe("lamp");
	});
	test("only the three choices parse", () => {
		for (const c of LIGHT_CHOICES) expect(parseLightChoice(c)).toBe(c);
		for (const bad of ["dark", "light", "", null, undefined, 3])
			expect(parseLightChoice(bad)).toBeNull();
	});
});

interface Env {
	search?: string;
	stored?: Record<string, string>;
	osDark?: boolean;
	storageThrows?: boolean;
	matchMediaThrows?: boolean;
}

/** Runs the boot script against a fake document and returns the <html> attributes it set. */
function boot(env: Env): Record<string, string> {
	const attrs: Record<string, string> = {};
	const document = {
		documentElement: {
			setAttribute: (k: string, v: string) => {
				attrs[k] = v;
			},
		},
	};
	const localStorage = {
		getItem: (k: string) => {
			if (env.storageThrows) throw new Error("blocked");
			return env.stored?.[k] ?? null;
		},
	};
	const matchMedia = () => {
		if (env.matchMediaThrows) throw new Error("no media");
		return { matches: env.osDark === true };
	};
	const location = { search: env.search ?? "" };
	new Function(
		"document",
		"localStorage",
		"matchMedia",
		"location",
		"URLSearchParams",
		lightBootScript(),
	)(document, localStorage, matchMedia, location, URLSearchParams);
	return attrs;
}

describe("the boot script", () => {
	test("is Daylight with no preference and a light OS", () => {
		expect(boot({})["data-light"]).toBe("day");
	});
	test("System (and no stored choice) resolves from the OS", () => {
		expect(boot({ osDark: true })["data-light"]).toBe("lamp");
		expect(
			boot({ osDark: true, stored: { [LIGHT_KEY]: "system" } })["data-light"],
		).toBe("lamp");
		expect(
			boot({ osDark: false, stored: { [LIGHT_KEY]: "system" } })["data-light"],
		).toBe("day");
	});
	test("a stored choice beats the OS", () => {
		expect(
			boot({ osDark: true, stored: { [LIGHT_KEY]: "day" } })["data-light"],
		).toBe("day");
		expect(
			boot({ osDark: false, stored: { [LIGHT_KEY]: "lamp" } })["data-light"],
		).toBe("lamp");
	});
	test("a shared link's ?light= beats storage", () => {
		expect(
			boot({ search: "?light=lamp", stored: { [LIGHT_KEY]: "day" } })[
				"data-light"
			],
		).toBe("lamp");
		expect(
			boot({ search: "?light=bogus", stored: { [LIGHT_KEY]: "lamp" } })[
				"data-light"
			],
		).toBe("lamp");
	});
	test("blocked storage and a missing matchMedia still leave a valid light", () => {
		expect(boot({ storageThrows: true, osDark: true })["data-light"]).toBe(
			"lamp",
		);
		expect(
			boot({ storageThrows: true, matchMediaThrows: true })["data-light"],
		).toBe("day");
	});
	test("density is applied only when compact", () => {
		expect(boot({ stored: { [DENSITY_KEY]: "compact" } })["data-density"]).toBe(
			"compact",
		);
		expect(
			boot({ stored: { [DENSITY_KEY]: "comfortable" } })["data-density"],
		).toBeUndefined();
	});
	test("is a constant: nothing from a request can reach it", () => {
		const src = lightBootScript();
		expect(src).toBe(lightBootScript());
		expect(src).not.toMatch(/<\/script/i);
		expect(src).not.toMatch(/\$\{/);
	});
});

describe("BootScript", () => {
	test("renders the inline script with the response's nonce", () => {
		const html = renderToString(<BootScript nonce="n0nc3-abc=" />);
		expect(html).toStartWith("<script");
		expect(html).toContain('nonce="n0nc3-abc="');
		expect(html).toContain('setAttribute("data-light"');
	});
	test("without a nonce (the client render) it carries no nonce attribute", () => {
		expect(renderToString(<BootScript nonce={undefined} />)).not.toContain(
			"nonce=",
		);
	});
	test("the root document renders it with the request's nonce, as its only script", () => {
		const root = readFileSync(
			join(import.meta.dir, "../../routes/__root.tsx"),
			"utf8",
		);
		expect(root).toMatch(/<BootScript\s+nonce=\{nonce\}/);
		expect(root).toContain("useRouter().options.ssr?.nonce");
	});
});

describe("the theme system is gone", () => {
	const SRC = join(import.meta.dir, "../..");
	const REMOVED = [
		"themes/",
		"ThemeSwitcher",
		"useThemeName",
		"themeBootstrapScript",
		"useDarkClassSync",
		"lib/theme",
		"data-theme",
		"data-mode",
		"mfw:v2:theme",
	];
	function walk(dir: string, out: string[] = []): string[] {
		for (const name of readdirSync(dir)) {
			const p = join(dir, name);
			if (statSync(p).isDirectory()) {
				if (name !== "node_modules") walk(p, out);
			} else if (/\.(tsx?|css|md)$/.test(name) && !/\.gen\.ts$/.test(name))
				out.push(p);
		}
		return out;
	}
	test("no directory, file or reference names the removed theme system", () => {
		expect(existsSync(join(SRC, "themes"))).toBe(false);
		expect(existsSync(join(SRC, "lib/theme.ts"))).toBe(false);
		const hits: string[] = [];
		for (const f of walk(SRC)) {
			if (f === import.meta.path) continue;
			const text = readFileSync(f, "utf8");
			for (const word of REMOVED)
				if (text.includes(word)) hits.push(`${relative(SRC, f)}: ${word}`);
		}
		expect(hits).toEqual([]);
	});
});
