import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { ChatBudget } from "../src/brain-runtime/chat-budget.ts";
import type { ChatAnswer } from "../src/brain-runtime/chat-thread.ts";
import { fakeBrain } from "../src/brain-runtime/fake-brain.ts";
import { type BrainUnit, brainUnit } from "./support/brain-unit.ts";

/**
 * Every title and free-text field a brain read hands the model is cut by code
 * points, with a mark that says so: one card with a megabyte for a title must
 * not push every other card out of what the lead can read.
 */

const MEGA = `QZMEGA ${"\u{1F680}".repeat(300_000)}${"x".repeat(400_000)}`;
const points = (s: string) => Array.from(s).length;
const LONE_SURROGATE =
	/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

let unit: BrainUnit | undefined;
afterEach(async () => {
	await unit?.runtime.chat.stop();
	await unit?.cleanup();
	unit = undefined;
});

async function start() {
	let budget: ChatBudget | null = null;
	const prompts: string[] = [];
	const u = await brainUnit({
		chat: {
			inference: () => ({
				async complete(prompt, opts) {
					prompts.push(prompt);
					return fakeBrain.complete(prompt, opts);
				},
			}),
			budget: {
				admit: (id: string, p: string) => budget?.admit(id, p),
				charge: (id: string, t: number, d: number) => budget?.charge(id, t, d),
				settle: (id: string) => budget?.settle(id),
				usage: () => budget?.usage(),
			} as unknown as ChatBudget,
		},
	});
	budget = new ChatBudget(join(u.root, "chat-budget.json"), () => u.clock.t);
	await u.runtime.tick();
	unit = u;
	return { u, prompts };
}

const boardOf = (prompt: string) =>
	JSON.parse(
		/<data-[0-9a-f]+ label="read board"[^>]*>\n([\s\S]*?)\n<\/data-/.exec(
			prompt,
		)?.[1] ?? "null",
	) as { tasks: { id: string; title: string }[]; total: number } | null;

async function chat(u: BrainUnit): Promise<ChatAnswer> {
	await u.runtime.chat.ask({
		text: "what is on the board?",
		key: "clip-key-1",
	});
	await u.runtime.chat.settled();
	const a = (await u.runtime.chat.thread.entries()).find(
		(e): e is ChatAnswer => e.kind === "answer",
	);
	if (!a) throw new Error("no answer");
	return a;
}

describe("what a read hands the model is clipped", () => {
	test("a 1 MB title among other cards: the lead still lists the others", async () => {
		const { u, prompts } = await start();
		await u.tasks.create({ title: "First plain card", status: "ready" });
		await u.tasks.create({ title: MEGA, status: "ready" });
		await u.tasks.create({ title: "Third plain card", status: "ready" });

		const raw = (await u.runtime.reads.read("board", {})) as {
			tasks: { title: string }[];
		};
		expect(raw.tasks).toHaveLength(3);
		const big = raw.tasks.find((t) => t.title.startsWith("QZMEGA"));
		expect(points(big?.title ?? "")).toBeLessThanOrEqual(220);
		expect(big?.title.endsWith("[title clipped]")).toBe(true);
		expect(big?.title).not.toMatch(LONE_SURROGATE);
		expect(JSON.stringify(raw).length).toBeLessThan(4_000);

		const a = await chat(u);
		const seen = boardOf(prompts.at(-1) ?? "");
		expect(seen?.tasks.map((t) => t.title)).toContain("First plain card");
		expect(seen?.tasks.map((t) => t.title)).toContain("Third plain card");
		expect(a.source).toBe("brain");
		expect(a.text).toContain("3 cards");
	}, 30_000);

	test("the other reads that carry the card clip it too, with its body and checklist", async () => {
		const { u } = await start();
		const t = await u.tasks.create({
			title: MEGA,
			status: "ready",
			body: "\u{1F680}".repeat(50_000),
			labels: ["l".repeat(5_000)],
		});
		for (const [tool, args] of [
			["task", { id: t.id }],
			["frontier", {}],
		] as const) {
			const out = JSON.stringify(await u.runtime.reads.read(tool, args));
			expect([tool, out.length < 60_000]).toEqual([tool, true]);
			expect(out).not.toMatch(/\\ud[89ab][0-9a-f]{2}(?!\\ud[c-f])/i);
		}
		const one = (await u.runtime.reads.read("task", { id: t.id })) as {
			body: string;
			labels: string[];
		};
		expect(points(one.body)).toBeLessThanOrEqual(20_020);
		expect(one.body).not.toMatch(LONE_SURROGATE);
		// 80 code points and the mark that says it was cut.
		expect(points(one.labels[0] ?? "")).toBeLessThanOrEqual(95);
	}, 30_000);

	test("a board too long for one chat read drops whole rows and stays readable", async () => {
		const { u, prompts } = await start();
		for (let i = 0; i < 60; i++)
			await u.tasks.create({
				title: `Card ${i} with a name of an ordinary length for a card`,
				status: "ready",
			});
		await chat(u);
		const seen = boardOf(prompts.at(-1) ?? "") as {
			tasks: unknown[];
			total: number;
			omitted: number;
		} | null;
		expect(seen?.total).toBe(60);
		expect(seen?.tasks.length).toBeGreaterThan(5);
		expect((seen?.tasks.length ?? 0) + (seen?.omitted ?? 0)).toBe(60);
	}, 30_000);
});
