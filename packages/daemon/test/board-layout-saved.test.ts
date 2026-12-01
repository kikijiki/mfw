/**
 * The saved board location is read back and its paths become git pathspecs, so
 * a record holding anything but plain relative paths is not used.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { removeTemps, temp } from "../../board-core/test/support/outside.ts";
import { readBoardLayout, recordBoardLocation } from "../src/board-layout.ts";

afterEach(removeTemps);

describe("the saved board location", () => {
	test("is used only while every protected path is plain and relative", async () => {
		const root = await temp("mfw-layout-");
		await recordBoardLocation(root, {
			version: 1,
			layout: "in-repo",
			root: join(root, "docs"),
			commitRepo: root,
			push: "with-code",
			protectedPaths: ["docs/board.yaml", "docs/tasks"],
		});
		const file = join(root, ".mfw", "state", "board-location.json");
		const saved = JSON.parse(await readFile(file, "utf8"));
		expect(await readBoardLayout(root)).not.toBeNull();
		for (const path of [
			"../outside",
			"docs/../../outside",
			"/etc",
			":(top)anything",
			"",
		]) {
			await writeFile(
				file,
				JSON.stringify({ ...saved, protectedPaths: [path] }),
			);
			expect([path, await readBoardLayout(root)]).toEqual([path, null]);
		}
	});
});
