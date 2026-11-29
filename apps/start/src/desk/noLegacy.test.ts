import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import {
	inProduction,
	PRODUCTION_SCAFFOLDS,
	READ_REBUILT,
	SCAFFOLD_SURFACES,
} from "./shell/scaffold/surfaces";
import { setScaffoldFromServer } from "./shell/scaffold-flag";

afterEach(() => setScaffoldFromServer(false));

/**
 * The legacy UI is going, one rebuilt screen at a time (LEAD-PLAN §0.3). This
 * test holds the two lists that make "going" checkable, and shrinks with every
 * slice:
 *
 *  - LEGACY_DIRS: directories under `apps/start/src` that hold old view code.
 *    Nothing outside them (and outside the scaffold directory) may import from
 *    one. A slice that rebuilds a surface moves its pure logic into `desk/`,
 *    deletes its view files, and removes the directory from this list when the
 *    last file is gone. At the end the list is empty and `features/` does not
 *    exist.
 *  - SCAFFOLDS: the screens that still have an old page mounted at
 *    `/_scaffold/...`. Must equal the registry (`shell/scaffold/surfaces.ts`)
 *    and the bodies the scaffold directory provides.
 */
export const LEGACY_DIRS: readonly string[] = ["components", "features"];

export const SCAFFOLDS: readonly string[] = [
	"home",
	"capacity",
	"settings",
	"board",
	"timeline",
	"task",
	"run",
	"review",
	"compare",
	"decision",
	"notebook",
	"node",
	"docs",
	"repo",
	"triggers",
	"desk-settings",
];

/**
 * The screens that show their old page even in a production build, because an
 * owner-critical action lives there with no rebuilt home yet. EXACTLY this list;
 * it shrinks with the slice that rebuilds each screen, and is empty at the end.
 */
export const PRODUCTION_SCAFFOLD_LIST: readonly string[] = [
	"settings",
	"home",
	"capacity",
	"desk-settings",
	"run",
	"review",
	"compare",
	"decision",
	"node",
	// The "arm these again" and trigger notes lead there, and no rebuilt screen arms one.
	"triggers",
];

/**
 * Screens rebuilt for reading whose scaffold stays for editing (a desk link to
 * them opens the rebuilt screen). EXACTLY this list; each must still be a
 * scaffold and must not be a production scaffold.
 */
export const READ_REBUILT_LIST: readonly string[] = ["task"];

const SRC = join(import.meta.dir, "..");
const SCAFFOLD_DIR = join(SRC, "desk", "shell", "scaffold");

function sources(dir: string): string[] {
	return readdirSync(dir).flatMap((name) => {
		const path = join(dir, name);
		if (statSync(path).isDirectory())
			return name === "node_modules" ? [] : sources(path);
		return /\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)
			? [path]
			: [];
	});
}

/** Every module specifier a file imports, statically or with `import()`. */
function specifiers(text: string): string[] {
	const out: string[] = [];
	for (const m of text.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g))
		if (m[1]) out.push(m[1]);
	return out;
}

/** The first segment under `src/` an import resolves to, or null for a package. */
function srcTopOf(from: string, spec: string): string | null {
	let target: string;
	if (spec.startsWith("~/")) target = join(SRC, spec.slice(2));
	else if (spec.startsWith(".")) target = resolve(dirname(from), spec);
	else return null;
	const rel = relative(SRC, target);
	return rel.startsWith("..") ? null : (rel.split("/")[0] ?? null);
}

const isLegacyFile = (file: string) =>
	LEGACY_DIRS.includes(relative(SRC, file).split("/")[0] ?? "");
const inScaffold = (file: string) => file.startsWith(`${SCAFFOLD_DIR}/`);

describe("nothing outside the scaffold imports the legacy UI", () => {
	test("the lists are real: each legacy dir exists, and none is listed twice", () => {
		for (const dir of LEGACY_DIRS)
			expect(statSync(join(SRC, dir)).isDirectory()).toBe(true);
		expect(new Set(LEGACY_DIRS).size).toBe(LEGACY_DIRS.length);
	});

	test("no file imports from a legacy dir except legacy files themselves and the scaffold", () => {
		const violations: string[] = [];
		for (const file of sources(SRC)) {
			if (isLegacyFile(file) || inScaffold(file)) continue;
			for (const spec of specifiers(readFileSync(file, "utf8"))) {
				const top = srcTopOf(file, spec);
				if (top && LEGACY_DIRS.includes(top))
					violations.push(`${relative(SRC, file)} -> ${spec}`);
			}
		}
		expect(violations).toEqual([]);
	});

	test("the scaffold directory is the only place under desk/ that touches the legacy UI", () => {
		const touching = sources(join(SRC, "desk"))
			.filter((f) =>
				specifiers(readFileSync(f, "utf8")).some((s) => {
					const top = srcTopOf(f, s);
					return top !== null && LEGACY_DIRS.includes(top);
				}),
			)
			.map((f) => relative(SRC, f));
		for (const f of touching)
			expect(f.startsWith("desk/shell/scaffold/")).toBe(true);
	});

	test("the old shell is gone: no sidebar, project layout, presence bar or sidebar preference", () => {
		const gone = [
			"AppShell",
			"ProjectLayout",
			"SidebarProject",
			"PresenceBar",
			"sidebarPreference",
			"features/shell",
			"features/presence",
		];
		const found: string[] = [];
		for (const file of sources(SRC)) {
			const text = readFileSync(file, "utf8");
			for (const word of gone)
				if (text.includes(word)) found.push(`${relative(SRC, file)}: ${word}`);
		}
		expect(found).toEqual([]);
	});
});

describe("the scaffold registry", () => {
	test("SCAFFOLDS equals the registered surfaces", () => {
		expect([...SCAFFOLDS].sort()).toEqual([...SCAFFOLD_SURFACES].sort());
	});

	test("the scaffold directory has a body for every surface, and nothing else", () => {
		const text = readFileSync(join(SCAFFOLD_DIR, "bodies.tsx"), "utf8");
		const table = text.slice(
			text.indexOf("const BODIES"),
			text.indexOf("} as never"),
		);
		const keys = [...table.matchAll(/^\t"?([a-z-]+)"?: [A-Za-z]+,$/gm)].map(
			(m) => m[1],
		);
		expect([...keys].sort()).toEqual([...SCAFFOLDS].sort());
	});

	test("the surfaces are all screens the desk has", async () => {
		const { SCREEN_KINDS } = await import("./shell/screen");
		for (const surface of SCAFFOLDS)
			expect(SCREEN_KINDS as readonly string[]).toContain(surface);
	});
});

describe("the old Home and History are deleted (P1.8)", () => {
	test("their directories are gone, and the per-device marker's functions with them", () => {
		for (const dir of ["features/home", "features/history"])
			expect(() => statSync(join(SRC, dir))).toThrow();
		const seen = readFileSync(join(SRC, "lib", "seen.ts"), "utf8");
		for (const gone of ["readSeenSeq", "writeSeenSeq", "readSeenMap"])
			expect(seen).not.toContain(gone);
	});

	/** The names that left with them. A sweep of every source in the repo's three code trees (this file excepted: it names them). */
	const DELETED = [
		"HomePage",
		"SinceYouLeft",
		"NeedsQueue",
		"LiveSection",
		"ProjectEventFeed",
		"useNeedActions",
		"readSeenSeq",
		"writeSeenSeq",
		"readSeenMap",
		"features/home",
		"features/history",
	];

	test("no source, test or doc refers to a deleted name", () => {
		const root = join(SRC, "..", "..", "..");
		const files: string[] = [];
		const walk = (dir: string) => {
			for (const name of readdirSync(dir)) {
				if (name === "node_modules" || name === ".git" || name.startsWith("."))
					continue;
				const path = join(dir, name);
				if (statSync(path).isDirectory()) walk(path);
				else if (/\.(ts|tsx|md|json|css)$/.test(name)) files.push(path);
			}
		};
		for (const tree of ["apps/start/src", "packages", "tools"])
			walk(join(root, tree));
		const found: string[] = [];
		for (const file of files) {
			if (file === join(import.meta.dir, "noLegacy.test.ts")) continue;
			const text = readFileSync(file, "utf8");
			for (const name of DELETED)
				if (text.includes(name)) found.push(`${relative(root, file)}: ${name}`);
		}
		expect(found).toEqual([]);
	});

	test("the room keeps exactly one scaffold body of the old Home: the escalations", () => {
		const text = readFileSync(join(SCAFFOLD_DIR, "bodies.tsx"), "utf8");
		expect(text).toContain("EscalationsPanel");
		expect(SCAFFOLDS).toContain("home");
		expect(PRODUCTION_SCAFFOLD_LIST).toContain("home");
	});
});

describe("the production allow-list", () => {
	test("is exactly the listed screens, each of which has a scaffold body", () => {
		expect([...(PRODUCTION_SCAFFOLDS as readonly string[])].sort()).toEqual(
			[...PRODUCTION_SCAFFOLD_LIST].sort(),
		);
		for (const kind of PRODUCTION_SCAFFOLD_LIST)
			expect(SCAFFOLDS).toContain(kind);
	});

	test("settings is on it: passkeys, tokens, providers and sessions must stay manageable", () => {
		expect(PRODUCTION_SCAFFOLD_LIST).toContain("settings");
	});

	test("the task left it: the rebuilt screen reads it, and nothing the old page does is on this list", () => {
		expect(PRODUCTION_SCAFFOLD_LIST).not.toContain("task");
		expect(inProduction("task")).toBe(false);
		// approving and rejecting still live on the review screen's old page
		expect(PRODUCTION_SCAFFOLD_LIST).toContain("review");
	});
});

describe("screens rebuilt for reading", () => {
	test("are exactly the listed ones, still scaffolds, never production scaffolds", () => {
		expect([...(READ_REBUILT as readonly string[])].sort()).toEqual(
			[...READ_REBUILT_LIST].sort(),
		);
		for (const kind of READ_REBUILT_LIST) {
			expect(SCAFFOLDS).toContain(kind);
			expect(PRODUCTION_SCAFFOLD_LIST).not.toContain(kind);
		}
	});

	test("a desk link to one opens the rebuilt screen, even while scaffolds are on", async () => {
		const { linkTo } = await import("./shell/scaffold-links");
		setScaffoldFromServer(true);
		expect(linkTo({ kind: "task", id: "MFW-1" }, "harbor")).toBe(
			"/p/harbor/tasks/MFW-1",
		);
		// a screen that still has only its old page opens that
		expect(linkTo({ kind: "decision", id: 3 }, "harbor")).toMatch(
			/^\/_scaffold\//,
		);
	});
});

describe("the production build has no /_scaffold routes", () => {
	test("no route file, and not the generated route tree, declares one", () => {
		const routes = join(SRC, "routes");
		for (const file of sources(routes))
			expect(readFileSync(file, "utf8")).not.toMatch(
				/createFileRoute\("[^"]*_scaffold/,
			);
		expect(readFileSync(join(SRC, "routeTree.gen.ts"), "utf8")).not.toContain(
			"_scaffold",
		);
		expect(readdirSync(routes).filter((f) => f.includes("scaffold"))).toEqual(
			[],
		);
	});

	const catchAll = async (pathname: string) => {
		const { Route } = await import("../routes/$");
		const beforeLoad = (
			Route as unknown as {
				options: {
					beforeLoad: (ctx: {
						location: { pathname: string; search: object };
					}) => void;
				};
			}
		).options.beforeLoad;
		try {
			beforeLoad({ location: { pathname, search: {} } });
			return "renders";
		} catch (error) {
			return (error as { isNotFound?: boolean }).isNotFound
				? "not-found"
				: "other";
		}
	};

	test("without scaffolds every /_scaffold path is a 404", async () => {
		expect(await catchAll("/_scaffold/p/harbor/board")).toBe("not-found");
		expect(await catchAll("/_scaffold")).toBe("not-found");
		expect(await catchAll("/_scaffold/anything/at/all")).toBe("not-found");
		expect(await catchAll("/nowhere")).toBe("not-found");
	});

	test("with scaffolds on, only a path that is a screen passes", async () => {
		setScaffoldFromServer(true);
		expect(await catchAll("/_scaffold/p/harbor/board")).toBe("renders");
		expect(await catchAll("/_scaffold/anything/at/all")).toBe("not-found");
		expect(await catchAll("/nowhere")).toBe("not-found");
	});

	test("the flag is the server's word: the environment decides, the browser repeats it", async () => {
		const { scaffoldRequestedByEnv } = await import("./shell/scaffold-flag");
		expect(scaffoldRequestedByEnv({})).toBe(false);
		expect(scaffoldRequestedByEnv({ MFW_UI_SCAFFOLD: "0" })).toBe(false);
		expect(scaffoldRequestedByEnv({ MFW_UI_SCAFFOLD: "true" })).toBe(false);
		expect(scaffoldRequestedByEnv({ MFW_UI_SCAFFOLD: "1" })).toBe(true);
		const router = readFileSync(join(SRC, "router.tsx"), "utf8");
		expect(router).toContain("createServerOnlyFn");
		expect(router).toContain("hydrate:");
		expect(router).toContain("dehydrate:");
	});
});
