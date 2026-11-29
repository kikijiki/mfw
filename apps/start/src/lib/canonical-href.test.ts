import { describe, expect, test } from "bun:test";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	isRedirect,
} from "@tanstack/react-router";
import { keepUrlEncoding } from "./canonical-href";

/** Addresses anyone can write. `new URL()` is what a server and a browser make of each. */
const HOSTILE = [
	"/p/ghost",
	"/p/%22",
	"/p/a%22b",
	"/p/%3C",
	"/p/%3E",
	"/p/%7B",
	"/p/%7D",
	"/p/%60",
	"/p/%5E",
	"/p/a%3Cb%3Ec",
	"/p/x%7By%7D%60z%5E",
	'/p/"<>{}`^',
	"/p/%00",
	"/p/%2F",
	"/p/%5C",
	"/p/%E2%80%AE",
	`/p/${"a".repeat(600)}`,
	"//evil.example",
	"//evil.example/%22",
	"/\\evil",
	"/\\evil/%22",
	"/%5C%5Cevil.example",
	"/p/..%2f",
	"/p/%3Cimg%20src%3Dx%20onerror%3Dalert(1)%3E",
	"/p/%22/board",
	"/p/%22/tasks/%7Bid%7D",
	"/p/%2522",
	"/p/%7C",
	"/p/a%20b",
	"/p/caf%C3%A9",
	'/p/harbor?q=%22%3C%7B%60"<',
	"/p/%22?q=1#frag",
];

function tree() {
	const root = createRootRoute();
	const index = createRoute({ getParentRoute: () => root, path: "/" });
	const desk = createRoute({ getParentRoute: () => root, path: "/p/$project" });
	const sub = createRoute({ getParentRoute: () => desk, path: "$" });
	return root.addChildren([index, desk.addChildren([sub])]);
}

/** The server's own step: ask for `path`; the redirect it answers with, or null. */
function serverRedirect(path: string, fixed: boolean): string | null {
	// what a server is handed: the request's URL, as `new URL` writes it
	const url = new URL(
		path.startsWith("//") ? `http://x${path}` : path,
		"http://x",
	);
	const router = createRouter({
		routeTree: tree(),
		isServer: true,
		history: createMemoryHistory({
			initialEntries: [url.href.slice(url.origin.length)],
		}),
	});
	if (fixed) keepUrlEncoding(router);
	try {
		router.beforeLoad();
		return null;
	} catch (e) {
		if (!isRedirect(e)) throw e;
		const resolved = router.resolveRedirect(e);
		return resolved.headers.get("Location");
	}
}

/** Follow redirects as a browser does, and say how it ends. */
function follow(path: string, fixed = true): string[] {
	const seen: string[] = [];
	let at = path;
	for (let hop = 0; hop < 6; hop++) {
		const to = serverRedirect(at, fixed);
		if (to === null) return seen;
		seen.push(to);
		// a Location resolves against the request, and is encoded again on the way
		const next = new URL(to, "http://x/p/");
		if (next.origin !== "http://x") return [...seen, `LEFT ${next.origin}`];
		at = next.pathname + next.search + next.hash;
	}
	return [...seen, "LOOP"];
}

describe("the server's canonical address is one a browser sends back unchanged", () => {
	test("the loop this fixes is real without it", () => {
		expect(follow("/p/%22", false).at(-1)).toBe("LOOP");
	});

	for (const path of HOSTILE)
		test(`${path.slice(0, 60)}: ends, in at most one redirect, on this host`, () => {
			const hops = follow(path);
			expect(hops).not.toContain("LOOP");
			expect(hops.length).toBeLessThanOrEqual(1);
			for (const to of hops) {
				expect(to.startsWith("/")).toBe(true);
				expect(to.startsWith("//")).toBe(false);
				expect(to.startsWith("/\\")).toBe(false);
			}
		});

	test("the address of a desk with these marks in its name is served as it is asked for, with the name intact", () => {
		for (const name of [
			'a"b',
			"a<b>c",
			"x{y}`z^",
			"<img src=x onerror=alert(1)>",
		]) {
			const asked = `/p/${encodeURIComponent(name)}`;
			// no redirect at all for the address the app's own links write
			if (!/[()!'*]/.test(name)) expect(serverRedirect(asked, true)).toBeNull();
			const router = createRouter({
				routeTree: tree(),
				isServer: true,
				history: createMemoryHistory({ initialEntries: [asked] }),
			});
			keepUrlEncoding(router);
			const match = router.matchRoutes(
				router.parseLocation(router.history.location),
			);
			expect(match.at(-1)?.params).toMatchObject({ project: name });
		}
	});

	test("only the path is rewritten: a search and a hash are the router's own", () => {
		const router = createRouter({
			routeTree: tree(),
			history: createMemoryHistory({ initialEntries: ["/"] }),
		});
		keepUrlEncoding(router);
		const built = router.buildLocation({
			to: "/p/$project",
			params: { project: 'a"b' },
			search: { q: '"{' },
			hash: "x{y}",
		} as never);
		expect(built.href.split("?")[0]).toBe("/p/a%22b");
		expect(built.publicHref).toBe(built.href);
		expect(built.href.endsWith("#x{y}")).toBe(true);
	});
});
