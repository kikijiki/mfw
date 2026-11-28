import { describe, expect, test } from "bun:test";
import type { AppRouter } from "@mfw/api";
import { createTRPCClient } from "@trpc/client";
import { observable } from "@trpc/server/observable";
import { renderToStaticMarkup } from "react-dom/server";

import { ReviewTitle } from "../features/review/ReviewTitle";
import { cleanDisplayFields, DISPLAY_FIELDS, shown } from "./shownData";
import { displayDataLink } from "./trpc";

/** Every direction control and zero-width character the screens must never show. */
const RAW =
	/[\u061C\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/;
const HOSTILE: string =
	"report \u202Egnp.exe\u2066\u2067\u2068\u2069\u200B\u200D\u2060\uFEFF\u061C\u200F end";
const CLEAN: string = "report gnp.exe end";

describe("shown", () => {
	test("drops everything unseen and nothing else", () => {
		expect(shown(HOSTILE)).toBe(CLEAN);
		expect(shown("two  spaces\n\tand lines … ½")).toBe(
			"two  spaces\n\tand lines … ½",
		);
	});
});

describe("display fields are cleaned wherever they sit", () => {
	test.each([...DISPLAY_FIELDS])("%s", (field) => {
		const out = cleanDisplayFields({
			rows: [{ deep: { [field]: HOSTILE } }],
			[field]: [HOSTILE, 3, null],
		}) as Record<string, unknown>;
		expect(RAW.test(JSON.stringify(out))).toBe(false);
	});

	test("a criteria item's words are cleaned, another list's are not", () => {
		const out = cleanDisplayFields({
			criteria: [{ id: "1", text: HOSTILE, checked: false }],
			entries: [{ text: HOSTILE }],
		});
		expect(out.criteria[0]?.text).toBe(CLEAN);
		expect(out.entries[0]?.text).toBe(HOSTILE);
	});

	test.each([
		"name",
		"branch",
		"path",
		"id",
		"ref",
		"body",
		"content",
		"oldText",
		"newText",
	])("%s is a key or content, and keeps its bytes", (field) => {
		const data = { [field]: HOSTILE };
		expect(cleanDisplayFields(data)).toBe(data);
	});

	test("what nothing changes is the same object, with its dates and maps", () => {
		const data = {
			title: "plain",
			at: new Date(0),
			set: new Set([1]),
			rows: [{ title: "a" }],
		};
		expect(cleanDisplayFields(data)).toBe(data);
		const dirty = { rows: data.rows, title: HOSTILE, at: data.at };
		const out = cleanDisplayFields(dirty);
		expect([out.rows === data.rows, out.at === data.at, out.title]).toEqual([
			true,
			true,
			CLEAN,
		]);
	});
});

describe("the web client's link", () => {
	test("answers and stream frames arrive cleaned", async () => {
		const client = createTRPCClient<AppRouter>({
			links: [
				displayDataLink,
				() => () =>
					observable((observer) => {
						observer.next({
							result: {
								type: "data",
								data: { title: HOSTILE, branch: HOSTILE },
							},
						});
						observer.complete();
					}),
			],
		});
		const got = (await client.tasks.get.query({
			project: "p",
			id: "MFW-1",
		})) as unknown as { title: string; branch: string };
		expect(got).toEqual({ title: CLEAN, branch: HOSTILE });
	});

	test("the app's client is built with it, before any transport", async () => {
		const source = await Bun.file(`${import.meta.dir}/trpc.ts`).text();
		const built = source.slice(source.indexOf("function makeTRPCClient"));
		expect(built.indexOf("displayDataLink,")).toBeGreaterThan(0);
		expect(built.indexOf("displayDataLink,")).toBeLessThan(
			built.indexOf("splitLink("),
		);
	});
});

describe("the review title", () => {
	test("is cleaned and isolated", () => {
		const html = renderToStaticMarkup(<ReviewTitle title={HOSTILE} />);
		expect(RAW.test(html)).toBe(false);
		expect(html).toStartWith("<bdi");
	});
});
