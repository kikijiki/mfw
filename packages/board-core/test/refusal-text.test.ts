/**
 * Hostile text through what the board CLI and every plain-text reason print for
 * a refused path: mfw's sentence holds none of it, and each value sits in a
 * frame it cannot close, open again, or hide inside.
 */

import { describe, expect, test } from "bun:test";
import { RefusedPathError } from "../src/confined.ts";
import { errorText, quoted, REFUSAL_SENTENCES } from "../src/refusal-text.ts";
import { HOSTILE_NAMES } from "./support/hostile.ts";

/** A mark that could close or open a frame, or a character nobody sees. */
const BREAKS =
	/["'`<>\u00ab\u00bb\u2018-\u201f\u2039\u203a\u300c-\u300f\uff02\uff07]|\p{Cc}|\p{Cf}|\p{Cs}|[\u2028\u2029\u2800\u3164\u115f\u1160\uffa0]/u;

describe("a hostile name in a refusal", () => {
	test("never reaches the sentence, and cannot leave its frame", () => {
		const failed: string[] = [];
		for (const [name, hostile] of HOSTILE_NAMES) {
			const error = new RefusedPathError("link-leaves", "board", {
				root: hostile,
				path: hostile,
				link: hostile,
				target: hostile,
			});
			if (!REFUSAL_SENTENCES.has(error.message)) {
				failed.push(`${name}: the message is not a fixed sentence`);
			}
			const text = errorText(error);
			if (!text.startsWith(error.message)) {
				failed.push(`${name}: the sentence is not first`);
			}
			// After it, one frame for each of the four values, and nothing else:
			// whatever a value held stayed between its marks.
			const frame = /(in|path|link|leads to): \u201c([^\u201c\u201d]*)\u201d/gu;
			const framed = [...text.matchAll(frame)];
			const rest = text.slice(error.message.length).replace(frame, "$1");
			if (rest !== " (in; path; link; leads to)") {
				failed.push(`${name}: not four framed values`);
			}
			for (const [, , inner = ""] of framed) {
				if (BREAKS.test(inner)) failed.push(`${name}: breaks the frame`);
				else if (Array.from(inner).length > 1900) {
					failed.push(`${name}: not cut`);
				}
			}
		}
		expect(failed).toEqual([]);
	});

	test("a cut never splits a character", () => {
		const cut = quoted(`${"a".repeat(299)}\u{1f600}\u{1f600}`);
		expect(/\p{Cs}/u.test(cut)).toBe(false);
	});
});
