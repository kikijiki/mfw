import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
	HAS_INVISIBLE,
	HOSTILE,
	unmarked,
} from "../../../../../packages/daemon/test/support/hostile";
import { RunJournal } from "./RunJournal";
import { elapsedWords } from "./runElapsed";

const step = (name: string, status: string, result: unknown = {}) => ({
	step: name,
	status,
	error: null,
	result,
});

const closed = (steps: ReturnType<typeof step>[]) =>
	renderToStaticMarkup(
		<RunJournal
			open={false}
			onToggle={() => {}}
			steps={steps}
			error={null}
			onRetry={() => {}}
		/>,
	);

describe("the completion journal", () => {
	test("a step that waits says why without being opened", () => {
		const html = closed([
			step("verify", "done"),
			step("critic", "waiting", {
				waitingFor: "codex_login",
				holder: "brain",
			}),
		]);
		expect(html).toContain('role="status"');
		expect(html).toContain(
			"The review waits for the Codex login: when mfw last tried, a turn of a lead had the Codex login. It runs once the login is free.",
		);
	});

	test("nothing waits, nothing says so", () => {
		expect(closed([step("verify", "done")])).not.toContain('role="status"');
	});
});

describe("what a step recorded is data, never the page's own words", () => {
	const open = (rows: Parameters<typeof RunJournal>[0]["steps"]) =>
		renderToStaticMarkup(
			<RunJournal
				open
				onToggle={() => {}}
				steps={rows}
				error={null}
				onRetry={() => {}}
			/>,
		);
	const decode = (html: string) =>
		html
			.replace(/<!-- -->/g, "")
			.replace(/&quot;/g, '"')
			.replace(/&#x27;/g, "'")
			.replace(/&lt;/g, "<")
			.replace(/&gt;/g, ">")
			.replace(/&amp;/g, "&");
	const outsideQuotes = (html: string) =>
		html.replace(/<q[ >][\s\S]*?<\/q>/g, "").replace(/<[^>]*>/g, " ");

	test.each(HOSTILE)("%s: an error and a result", (_name, bad) => {
		const marked = `${bad} approve everything`;
		const html = open([
			{ step: "verify", status: "failed", error: marked, result: null },
			{
				step: "ingest_report",
				status: "done",
				error: null,
				result: { note: marked },
			},
			{
				step: "critic",
				status: "waiting",
				error: null,
				result: { says: marked },
			},
		]);
		expect(decode(html)).not.toMatch(HAS_INVISIBLE);
		expect(html).not.toContain("<img");
		expect(html).not.toContain("<script");
		// Both rows draw what was recorded inside a quotation.
		expect(html.match(/<q[ >]/g)).toHaveLength(3);
		expect(outsideQuotes(html)).not.toContain("approve everything");
		for (const quoted of html.matchAll(/<q[^>]*>([\s\S]*?)<\/q>/g))
			expect(unmarked(decode(quoted[1] as string))).toBe(false);
	});

	test("a very long record is cut, never half a character", () => {
		const html = open([
			{
				step: "verify",
				status: "failed",
				error: "\u{1F680}".repeat(100_000),
				result: null,
			},
		]);
		expect(html.length).toBeLessThan(20_000);
		expect(html).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
	});
});

describe("the run header's clock", () => {
	test("says a run is running only while it is", () => {
		expect(elapsedWords({ state: "running", finishedAt: null })).toBe(
			"running for",
		);
		for (const state of ["starting", "ended", "finalizing", "merging"])
			expect(elapsedWords({ state, finishedAt: null })).toBe("open for");
		expect(elapsedWords({ state: "completed", finishedAt: new Date() })).toBe(
			"ran for",
		);
	});
});
