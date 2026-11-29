/**
 * The remote runtime stops a run by signalling the process group its pid record
 * names. A record read as 0 or 1 signals the caller's own group or everything,
 * so it signals only what it can show is the run's own, and else says so and
 * records no kill. In a box that holds nothing else (support/hostile-box.ts).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { noHostileBox, runInHostileBox } from "./support/hostile-box.ts";
import { liveGate } from "./support/live-gate.ts";

const FIXTURES = resolve(import.meta.dir, "../../../.work/live-sandbox");
const PROBE = resolve(import.meta.dir, "support/box-remote-kill.ts");
const skip = liveGate("remote-runtime-kill", noHostileBox());

interface Row {
	name: string;
	code: number;
	victim: boolean;
	bystander: boolean;
	exit: string | null;
	refused: boolean;
}

describe.skipIf(skip !== null)("the remote runtime's kill", () => {
	const rows = new Map<string, Row>();
	let launch: Record<string, string> | null = null;
	let scratch = "";
	let printed = "";
	beforeAll(async () => {
		mkdirSync(FIXTURES, { recursive: true });
		scratch = realpathSync(mkdtempSync(join(FIXTURES, "remote-kill-")));
		const run = await runInHostileBox(scratch, PROBE);
		printed = `exit ${run.code}\n${run.stdout}\n${run.stderr.slice(-3000)}`;
		for (const line of run.stdout.split("\n")) {
			if (line.startsWith("CASE ")) {
				const row = JSON.parse(line.slice(5)) as Row;
				rows.set(row.name, row);
			}
			if (line.startsWith("LAUNCH ")) launch = JSON.parse(line.slice(7));
		}
	}, 120_000);
	afterAll(() => rmSync(scratch, { recursive: true, force: true }));

	const row = (name: string) => {
		const found = rows.get(name);
		if (!found) throw new Error(`no result for ${name}: ${printed}`);
		return found;
	};

	test("ends the run's own group, and records it", () => {
		expect(row("itsOwn")).toMatchObject({
			code: 0,
			victim: false,
			bystander: true,
			exit: "killed:test",
		});
	});

	test.each([
		"empty",
		"zero",
		"negative",
		"text",
		"noStart",
		"anotherStart",
		"one",
	])("signals nothing and records no kill for the record %s", (name) => {
		expect(row(name)).toMatchObject({
			victim: true,
			bystander: true,
			exit: null,
			refused: true,
		});
		expect(row(name).code).not.toBe(0);
	});

	test("a launch records its pid and when it started", () => {
		if (!launch) throw new Error(`no launch result: ${printed}`);
		expect(launch.pid).toBe(launch.launched as string);
		expect(launch.start).toBe(launch.own as string);
	});
});
