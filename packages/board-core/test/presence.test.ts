/**
 * The one answer to "is something there": nothing only where that is proven.
 * Holds the pinned Bun to what the rule rests on.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { entryAt, isAbsence, targetAt } from "../src/presence.ts";
import { removeTemps, temp } from "./support/outside.ts";

const locked: string[] = [];
afterEach(async () => {
	for (const dir of locked.splice(0)) chmodSync(dir, 0o700);
	await removeTemps();
});

const codeOf = (call: () => unknown): string => {
	try {
		return call() === null ? "nothing" : "something";
	} catch (e) {
		return (e as NodeJS.ErrnoException).code ?? "?";
	}
};

describe("whether something is there", () => {
	test("is not proven where the way to it cannot be walked, whatever the look said", async () => {
		const base = await temp("mfw-presence-");
		writeFileSync(join(base, "file"), "x");
		mkdirSync(join(base, "locked", "in"), { recursive: true });
		chmodSync(join(base, "locked"), 0);
		locked.push(join(base, "locked"));
		const notFolder = Object.assign(new Error("ENOTDIR"), { code: "ENOTDIR" });
		// The same failure is proof where the walk meets the file itself.
		expect(isAbsence(notFolder, join(base, "file", "x"))).toBe(true);
		expect(isAbsence(notFolder, join(base, "locked", "in"))).toBe(false);
	});

	test("is no only where that is proven: no such entry, or a file in the way", async () => {
		const base = await temp("mfw-presence-");
		writeFileSync(join(base, "file"), "x");
		symlinkSync("round", join(base, "round"));
		symlinkSync("later", join(base, "dangling"));
		symlinkSync("file", join(base, "through"));
		symlinkSync(`/proc/self/root${base}/file`, join(base, "own"));
		mkdirSync(join(base, "locked", "in"), { recursive: true });
		chmodSync(join(base, "locked"), 0);
		locked.push(join(base, "locked"));
		for (const [path, entry, target] of [
			["none", "nothing", "nothing"],
			["file", "something", "something"],
			["dangling", "something", "nothing"],
			["file/x", "nothing", "nothing"],
			["file/", "nothing", "nothing"],
			["through/x", "nothing", "nothing"],
			// A way that means something else to each process proves nothing.
			["own/x", "ENOTDIR", "ENOTDIR"],
			["round", "something", "ELOOP"],
			["round/x", "ELOOP", "ELOOP"],
			["n".repeat(300), "ENAMETOOLONG", "ENAMETOOLONG"],
			["a/".repeat(2500), "ENAMETOOLONG", "ENAMETOOLONG"],
			["locked/in", "EACCES", "EACCES"],
		] as const) {
			const at = join(base, path);
			expect([
				path.slice(0, 9),
				codeOf(() => entryAt(at)),
				codeOf(() => entryAt(Buffer.from(at))),
				codeOf(() => targetAt(at)),
			]).toEqual([path.slice(0, 9), entry, entry, target]);
		}
	});
});
