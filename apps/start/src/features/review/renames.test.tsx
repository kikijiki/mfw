import { describe, expect, test } from "bun:test";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
	AcknowledgeUnshown,
	FileTitle,
	PagedDiffView,
	UnshownFile,
} from "./ChangeFiles";
import { DiffView } from "./DiffView";
import { FileList } from "./ReviewPage";

/**
 * Moving a file removes it from where it was. Wherever a person is shown a file
 * they are about to approve, a moved one says where it came from: a file moved
 * out of `src/auth` must not read as a new, harmless file.
 */

const FROM = "src/auth/require-owner.ts";
const TO = "docs/notes-scratch.txt";

const file = (over: Record<string, unknown> = {}) => ({
	key: "aa",
	path: TO,
	oldPath: FROM,
	status: "renamed" as const,
	contentsUnchanged: true,
	oldText: "export const guard = 1;\n".repeat(30),
	newText: "export const guard = 1;\n".repeat(30),
	binary: false,
	unshown: null,
	paged: false,
	mode: null,
	added: 0,
	removed: 0,
	...over,
});

const edited = () =>
	file({ contentsUnchanged: false, newText: "export const open = 1;\n" });

const binary = (over: Record<string, unknown> = {}) =>
	file({
		binary: true,
		oldText: "",
		newText: "",
		added: null,
		removed: null,
		unshown: {
			why: "binary",
			old: { mode: "100644", bytes: 9, hash: "a".repeat(40) },
			new: { mode: "100644", bytes: 9, hash: "a".repeat(40) },
		},
		...over,
	});

/** The words on the screen, tags taken out. */
const words = (node: ReactElement) =>
	renderToStaticMarkup(node)
		.replace(/<[^>]*>/g, "")
		.replace(/\s+/g, " ");

const MOVE = `“${FROM}” → “${TO}”`;
const noop = () => {};

const diff = (f: ReturnType<typeof file>, unified = true) =>
	words(
		<DiffView
			file={f}
			comments={[]}
			unified={unified}
			onAdd={noop}
			onResolve={noop}
			onRemove={noop}
		/>,
	);

const SCREENS: [string, (f: ReturnType<typeof file>) => string][] = [
	[
		"the file list",
		(f) => words(<FileList files={[f]} comments={[]} onSelect={noop} wide />),
	],
	[
		"the file picker",
		(f) =>
			words(
				<FileList files={[f]} comments={[]} onSelect={noop} wide={false} />,
			),
	],
	["a diff, unified", (f) => diff(f)],
	["a diff, side by side", (f) => diff(f, false)],
	["a file's title in Compare", (f) => words(<FileTitle file={f} />)],
];

describe("a moved file says where it came from", () => {
	test.each(SCREENS)("in %s", (_where, draw) => {
		const pure = draw(file());
		expect(pure).toContain(MOVE);
		expect(pure).toContain("moved, contents unchanged");
		const changed = draw(edited());
		expect(changed).toContain(MOVE);
		expect(changed).toContain("moved");
		expect(changed).not.toContain("contents unchanged");
	});

	test("in the card of a file that cannot be shown, and its acknowledgement", () => {
		for (const said of [
			words(<UnshownFile file={binary()} />),
			words(
				<AcknowledgeUnshown
					files={[binary()]}
					checked={false}
					onChange={noop}
				/>,
			),
		]) {
			expect(said).toContain(MOVE);
			expect(said).toContain("moved, contents unchanged");
		}
	});

	test("in a file read in parts", () => {
		const said = words(
			<PagedDiffView
				path={TO}
				from={FROM}
				contentsUnchanged={false}
				page={0}
				pages={2}
				text={"+a\n"}
				onPage={noop}
			/>,
		);
		expect(said).toContain(MOVE);
		expect(said).toContain("moved");
	});

	test("a file that stayed where it was has no arrow", () => {
		const stayed = file({
			status: "modified",
			oldPath: TO,
			contentsUnchanged: false,
			newText: "x\n",
		});
		for (const [, draw] of SCREENS) {
			const said = draw(stayed);
			expect(said).not.toContain("→");
			expect(said).not.toContain("moved");
		}
	});
});

describe("a long file is marked where files are chosen", () => {
	const long = () =>
		file({
			status: "modified",
			oldPath: TO,
			contentsUnchanged: false,
			oldText: "",
			newText: "",
			paged: true,
		});

	test.each(
		SCREENS.filter(([where]) => !where.startsWith("a diff")),
	)("in %s", (_where, draw) => {
		expect(draw(long())).toContain("long, in parts");
	});
});
