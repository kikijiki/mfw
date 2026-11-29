import { describe, expect, test } from "bun:test";
import { LandingGate, LandingNowError } from "../src/landing-gate.ts";

/** Several tasks taken as one section against their landings. */
const pause = (ms = 10) => Bun.sleep(ms);

describe("changeAll", () => {
	test("no landing of any of them starts until it ends", async () => {
		const gate = new LandingGate();
		const order: string[] = [];
		const begun = Promise.withResolvers<void>();
		const landing = begun.promise.then(() =>
			gate.land("b", async () => void order.push("b landed")),
		);
		await gate.changeAll(
			() => ["a", "b"],
			async () => {
				begun.resolve();
				await pause();
				await gate.change("a", async () => void order.push("a written"));
				await pause();
				await gate.change("b", async () => void order.push("b written"));
			},
		);
		await landing;
		expect(order).toEqual(["a written", "b written", "b landed"]);
	});

	test("one of them landing: refused before anything", async () => {
		const gate = new LandingGate();
		const done = Promise.withResolvers<void>();
		const landing = gate.land("b", () => done.promise);
		await pause();
		let ran = false;
		await expect(
			gate.changeAll(
				() => ["a", "b"],
				async () => {
					ran = true;
				},
			),
		).rejects.toBeInstanceOf(LandingNowError);
		expect(ran).toBe(false);
		done.resolve();
		await landing;
	});

	// A task's deletion holds the task and then asks for its parent; a merge of
	// tasks holds them in the order named. Neither order may hang with this.
	for (const [first, second] of [
		["child", "parent"],
		["parent", "child"],
	] as const)
		test(`with a section that holds the ${first} and asks for the ${second}: neither waits for ever`, async () => {
			const gate = new LandingGate();
			const holding = Promise.withResolvers<void>();
			const go = Promise.withResolvers<void>();
			const other = gate.change(first, async () => {
				holding.resolve();
				await go.promise;
				await gate.change(second, async () => {});
				return "other";
			});
			await holding.promise;
			const all = gate.changeAll(
				() => ["parent", "child"],
				async () => "all",
			);
			await pause();
			go.resolve();
			expect(await Promise.all([other, all])).toEqual(["other", "all"]);
		}, 2_000);

	test("a task added while it waited is taken too", async () => {
		const gate = new LandingGate();
		const ids = ["a"];
		const release = Promise.withResolvers<void>();
		const first = gate.change("a", () => release.promise);
		await pause();
		const taken = gate.changeAll(
			() => [...ids],
			async (all) => [...all],
		);
		ids.push("new");
		release.resolve();
		await first;
		expect(await taken).toEqual(["a", "new"]);
	});
});
