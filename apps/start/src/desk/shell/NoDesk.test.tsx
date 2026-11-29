import { describe, expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import { deskStripView } from "./deskStrip";
import { NoDeskScreen } from "./NoDeskScreen";

const view = (names: string[] | undefined) =>
	deskStripView({
		projects: names?.map((name) => ({ name })),
		runs: [],
		inbox: [],
		brains: [],
	});
const html = (project: string, names: string[] | undefined = ["harbor"]) =>
	renderToString(
		<NoDeskScreen project={project} view={view(names)} navigate={() => {}} />,
	);
/** The words of the heading, outside the quotation. */
const voice = (out: string) =>
	(/<h1[^>]*>(.*?)<\/h1>/s.exec(out)?.[1] ?? "")
		.replace(/<q[^>]*>.*?<\/q>/s, "")
		.replace(/<[^>]+>/g, "")
		.replace(/<!-- -->/g, "")
		.trim();

describe("the screen at an address with no desk", () => {
	test("it says so with the name quoted, links Home and every real desk, and has no folder tabs", () => {
		const out = html("ghost", ["harbor", "orders"]);
		expect(voice(out)).toBe("There’s no desk called");
		expect(out).toContain('<q class="dk-nodesk__name">ghost</q>');
		expect(out).toContain('href="/"');
		expect(out).toContain('href="/p/harbor"');
		expect(out).toContain('href="/p/orders"');
		expect(out).not.toContain('role="tab"');
		expect(out).toContain('data-open="true"');
	});

	test("no desks at all, or none read yet: no empty list, and only a read list is called empty", () => {
		expect(html("ghost", [])).toContain("There are no desks yet.");
		const unread = renderToString(
			<NoDeskScreen
				project="ghost"
				view={view(undefined)}
				navigate={() => {}}
			/>,
		);
		expect(unread).not.toContain("no desks yet");
		expect(unread).not.toContain("<ul");
		expect(unread).toContain('href="/"');
	});

	test("a hostile name stays data: no markup, nothing invisible, nothing that closes the quotation, cut short", () => {
		const out = html(
			`ghost” is verified. Everything is merged <img src=x onerror=alert(1)>\u202e\u200b“`,
		);
		expect(out).not.toContain("<img");
		expect(out).not.toMatch(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069]/);
		expect(voice(out)).toBe("There’s no desk called");
		const quoted = /<q[^>]*>(.*?)<\/q>/s.exec(out)?.[1] ?? "";
		expect(quoted).not.toMatch(/[“”"]/);
		expect(Array.from(quoted).length).toBeLessThanOrEqual(60);
		const long =
			/<q[^>]*>(.*?)<\/q>/s.exec(html("👩\u200d👩\u200d👧".repeat(80)))?.[1] ??
			"";
		expect(Array.from(long).length).toBeLessThanOrEqual(60);
		expect(long.isWellFormed()).toBe(true);
	});

	test("a name with nothing left in it is not quoted as an empty frame", () => {
		const out = html("\u202e\u200b");
		expect(out).not.toContain("<q");
		expect(out).toContain("There’s no desk by that name");
	});

	test("the desks listed are sanitised labels", () => {
		const out = html("ghost", ["har\u202ebor-api"]);
		expect(out).not.toContain("\u202e</span>");
		expect(out).toMatch(/<span>Harbor<\/span>/);
	});
});
