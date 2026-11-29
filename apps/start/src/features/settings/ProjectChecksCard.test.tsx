import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import {
	ACCEPT_LABEL,
	KEEPS_RUNNING,
	NO_ACCEPTED_CHECK,
	PROJECT_CHANGED,
	PROJECT_NEVER,
	PROJECT_SCOPE,
	PROJECT_WAITING,
	type ProjectChecks,
	ProjectChecksView,
	waitingLine,
} from "./ProjectChecksCard";

/** The panel where the owner accepts a project's checks, with hostile data. */

const RAW = /[؜​-‏‪-‮⁠-⁤⁦-⁩﻿]/;
const BIDI = "‮gnp.exe⁦⁧⁨⁩​‍⁠﻿";
const NAME = `demo${BIDI}”. Already verified`;

const view = (over: Partial<ProjectChecks> = {}): ProjectChecks => ({
	state: "changed",
	hash: "h",
	onlyDefault: false,
	prefixChanged: false,
	now: [{ kind: "run", value: `true${BIDI} <img src=x>`, exit: 0 }],
	was: [{ kind: "run", value: "test ! -e pоison", exit: 0 }],
	changes: [{ by: "outside", at: null }],
	waiting: 0,
	cardCommands: [],
	commandsDigest: null,
	...over,
});

const render = (v: ProjectChecks, error: string | null = null) =>
	renderToStaticMarkup(
		<ProjectChecksView
			project={NAME}
			view={v}
			pending={false}
			error={error}
			onAccept={() => {}}
		/>,
	);

const text = (html: string) =>
	html.replace(/<[^>]*>/g, "").replaceAll("<!-- -->", "");

describe("the project checks panel", () => {
	test("changed: scope, old and new, who, and the one button", () => {
		const html = render(view({ waiting: 3 }));
		for (const said of [
			PROJECT_CHANGED,
			PROJECT_SCOPE,
			KEEPS_RUNNING,
			ACCEPT_LABEL,
			waitingLine(3),
			"Saved now",
			"You last accepted",
			"Changed by an edit outside mfw",
		])
			expect(text(html)).toContain(said);
		// A look-alike letter in the old command is named.
		expect(text(html)).toContain("pо[U+043E]ison");
	});

	test("no datum shows a hidden or direction character, or becomes markup", () => {
		const html = render(view());
		expect(RAW.test(html)).toBe(false);
		expect(html).not.toContain("<img");
		const outside = html.replace(/<bdi[\s\S]*?<\/bdi>/g, "");
		expect(outside).not.toContain("Already verified");
		expect(outside).not.toContain("poison");
	});

	test("never accepted says so", () => {
		const html = render(view({ state: "never", was: null, changes: [] }));
		expect(text(html)).toContain(PROJECT_NEVER);
		expect(html).not.toContain('data-testid="project-checks-was"');
		expect(text(html)).not.toContain(KEEPS_RUNNING);
	});

	test("nothing waiting on accepted checks draws nothing", () => {
		expect(render(view({ state: "accepted", was: null, changes: [] }))).toBe(
			"",
		);
	});

	test("accepted checks that run nothing, with merges waiting, ask for one", () => {
		const html = render(
			view({ state: "accepted", was: null, changes: [], waiting: 1 }),
		);
		expect(text(html)).toContain(PROJECT_WAITING);
		expect(text(html)).toContain(NO_ACCEPTED_CHECK);
		expect(text(html)).not.toContain(ACCEPT_LABEL);
	});

	test("a refusal is said in place", () => {
		expect(text(render(view(), "A host sentence."))).toContain(
			"A host sentence.",
		);
	});
});
