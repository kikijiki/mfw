import { afterEach, describe, expect, test } from "bun:test";
import { config } from "zod";
import { applyCspSafeZod } from "./csp-safe";

describe("zod does not probe for eval in the browser", () => {
	afterEach(() => config({ jitless: false }));

	test("in a browser zod runs jitless, so `new Function` is never tried", () => {
		applyCspSafeZod(true);
		expect(config().jitless).toBe(true);
	});

	test("on the server nothing changes", () => {
		config({ jitless: false });
		applyCspSafeZod(false);
		expect(config().jitless).toBe(false);
	});

	test("the app entry applies it before any schema runs", async () => {
		const { readFileSync } = await import("node:fs");
		const router = readFileSync(`${import.meta.dir}/../router.tsx`, "utf8");
		expect(router).toContain('import "~/lib/csp-safe"');
	});
});
