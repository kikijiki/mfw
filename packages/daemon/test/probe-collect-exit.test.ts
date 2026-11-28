import { describe, expect, spyOn, test } from "bun:test";
import type { CompiledSandbox } from "../src/containment/compile-bwrap.ts";
import { PROBE_READY, PROBE_RESULT } from "../src/containment/probe-child.ts";
import {
	PROBE_ITEMS,
	probeOutcome,
} from "../src/containment/probe-evaluate.ts";
import type { ProbePlan } from "../src/containment/probe-run.ts";
import { collectProbeWith as collectProbe } from "./support/probe-collect.test-only.ts";
import { expectation, good, scope } from "./support/probe-observations.ts";

/**
 * How the probe's process ended is part of its answer. The output below is the
 * honest one (every item passes after exit 0), so these cases show that a good
 * report does not excuse a bad ending.
 */

const HONEST = `${PROBE_READY}\n${PROBE_RESULT} ${JSON.stringify(good())}\n`;

/** A child that says `HONEST` and then ends as told. */
const childThat = (end: { code?: number; hangs?: boolean }) => () => {
	let finish: (code: number) => void = () => {};
	const exited = new Promise<number>((r) => {
		finish = r;
	});
	let out: ReadableStreamDefaultController<Uint8Array> | undefined;
	const stdout = new ReadableStream<Uint8Array>({
		start(c) {
			out = c;
			c.enqueue(new TextEncoder().encode(HONEST));
			if (!end.hangs) {
				c.close();
				finish(end.code ?? 0);
			}
		},
	});
	return {
		pid: 1,
		stdin: { write() {}, end() {} },
		stdout,
		stderr: new Blob([""]).stream(),
		exited,
		kill() {
			out?.close();
			// As Bun reports a child ended by SIGKILL.
			finish(137);
		},
	};
};

const collect = async (
	end: { code?: number; hangs?: boolean },
	timeoutMs = 5_000,
) => {
	const warn = spyOn(console, "warn").mockImplementation(() => {});
	try {
		return await collectProbe(
			{ env: {} } as unknown as CompiledSandbox,
			{ spec: {}, expectation: expectation() } as unknown as ProbePlan,
			{
				scope: "systemd",
				timeoutMs,
				readCgroup: () => scope(),
				launch: childThat(end) as never,
			},
		);
	} finally {
		warn.mockRestore();
	}
};

const allFail = async (items: Awaited<ReturnType<typeof collect>>) => {
	expect(items.map((i) => i.id)).toEqual([...PROBE_ITEMS]);
	expect(items.filter((i) => i.status !== "fail")).toEqual([]);
	expect(probeOutcome(items)).not.toBe("passed");
};

describe("how the probe ended decides before what it said", () => {
	test("the honest report and exit 0 passes every item", async () => {
		const items = await collect({ code: 0 });
		expect(items.filter((i) => i.status !== "pass")).toEqual([]);
		expect(items).toHaveLength(PROBE_ITEMS.length);
	});

	for (const code of [1, 2, 132, 134, 139]) {
		test(`the same report and exit ${code} fails every item`, async () => {
			const items = await collect({ code });
			await allFail(items);
			expect(items[0]?.detail).toContain(`the probe exited with ${code}`);
		});
	}

	test("the same report from a child killed by a signal fails every item", async () => {
		const items = await collect({ code: 137 });
		await allFail(items);
		expect(items[0]?.detail).toContain("the probe exited with 137");
	});

	test("a real child ended by a signal does not read as exit 0", async () => {
		for (const signal of ["SIGKILL", "SIGSEGV", "SIGTERM"] as const) {
			const child = Bun.spawn([
				process.execPath,
				"-e",
				"await Bun.sleep(30000)",
			]);
			child.kill(signal);
			expect(await child.exited, signal).not.toBe(0);
		}
	});

	test("the same report from a child that never ends is killed and fails", async () => {
		const items = await collect({ hangs: true }, 30);
		await allFail(items);
		expect(items[0]?.detail).toContain("timed out");
	});
});
