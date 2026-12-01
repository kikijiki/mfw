import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { decisions, runSteps } from "@mfw/db/schema";
import type { InferenceClient } from "../src/brain.ts";
import { ChatBudget } from "../src/brain-runtime/chat-budget.ts";
import { runEventsPath } from "../src/containment/run-dir.ts";
import { git } from "../src/git.ts";
import { type BrainUnit, brainUnit } from "./support/brain-unit.ts";
import { u as cp } from "./support/hostile.ts";

/**
 * What the lead ACTS on is the card as it was written. A turn that can write a
 * card back (`update_task`) must read it byte for byte, or the reading itself
 * becomes an edit: shell tests, TOML tables, wiki links, route paths and emoji
 * all pass through unchanged. Only the CHAT model, whose answer is read for
 * phrase markers and which can write nothing, sees text with them taken out.
 */

const BIN = "[[bin]]";
const SHELL = 'if [[ -n "$CI" ]]; then echo ci; fi';
/** Everything a rewriting pass would be tempted to touch. */
const ODD = `${BIN} ${SHELL} ［［wiki｜link］］ a | b ${cp(0x1f468)}${cp(0x200d)}${cp(0x1f469)} x${cp(0x200b)}y ´˝ ”q“`;
const BODY = `Cargo.toml needs:\n\n${BIN}\nname = "x"\n\n\n\n\`\`\`bash\n${SHELL}\n\`\`\`\n${ODD}\n\ttabbed  `;
const TITLE = `Build ${BIN} when ${SHELL}`;
// The board refuses a pair of brackets in a glob; one alone is a route's name.
const PATH = "app/[slug]/page.tsx";
const CHECK = `${SHELL}\n${"echo step; ".repeat(150)}`;

let unit: BrainUnit | undefined;
afterEach(async () => {
	await unit?.runtime.chat.stop();
	await unit?.cleanup();
	unit = undefined;
});

async function start(chat?: InferenceClient) {
	let budget: ChatBudget | null = null;
	const u = await brainUnit(
		chat
			? {
					chat: {
						inference: () => chat,
						budget: {
							admit: (id: string, p: string) => budget?.admit(id, p),
							charge: (id: string, t: number, d: number) =>
								budget?.charge(id, t, d),
							settle: (id: string) => budget?.settle(id),
							usage: () => budget?.usage(),
						} as unknown as ChatBudget,
					},
				}
			: {},
	);
	budget = new ChatBudget(join(u.root, "chat-budget.json"), () => u.clock.t);
	unit = u;
	return u;
}

async function card(u: BrainUnit) {
	const made = await u.tasks.create(
		{
			title: TITLE,
			status: "ready",
			body: BODY,
			labels: [BIN],
			owns: [PATH],
			criteria: [{ text: ODD }],
			verification: {
				verifier: "deterministic",
				checks: [{ run: CHECK, expect_exit: 0 }],
			},
		},
		{ by: "owner" },
	);
	const stored = await u.tasks.get(made.id);
	if (!stored) throw new Error("no card");
	// The board keeps what was written: the reads are compared with what it keeps.
	expect(stored.body).toContain(SHELL);
	expect(stored.body).toContain(BIN);
	return stored;
}

/** A run of the card with the same text in its label, report, log and diff. */
async function ran(u: BrainUnit, taskId: string) {
	const repo = u.root;
	const run = async (...args: string[]) =>
		git(["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], repo);
	await run("init", "-q", "-b", "main");
	await writeFile(join(repo, "a.sh"), "x\n");
	await run("add", "a.sh");
	await run("commit", "-q", "-m", "base");
	const base = (await run("rev-parse", "HEAD")).stdout.trim();
	await writeFile(join(repo, "a.sh"), `${SHELL}\n${BIN}\n`);
	await run("commit", "-q", "-m", "change", "--", "a.sh");
	const id = "01RUNPRESERVED";
	// As the host holds a finished run's work: under its quarantine ref.
	await run("update-ref", `refs/mfw/quarantine/${id}`, "HEAD");
	await run("reset", "-q", "--hard", base);
	const workspace = join(u.root, "gone", id, "tree");
	await mkdir(workspace, { recursive: true });
	await u.registry.create({
		id,
		kind: "task",
		taskId,
		label: `${BIN} ${PATH}`,
		model: "sonnet",
		providerId: "claude-cli",
		cwd: workspace,
		workspacePath: workspace,
		baseSha: base,
		branch: "main",
	});
	const log = runEventsPath(u.registry.runDir(id));
	await mkdir(dirname(log), { recursive: true });
	await writeFile(
		log,
		`${JSON.stringify({ ts: "2026-01-01T00:00:00Z", seq: 1, type: "message", role: "assistant", text: ODD })}\n`,
	);
	await u.handle.db.insert(runSteps).values({
		runId: id,
		step: "verify",
		seq: 1,
		status: "done",
		result: { detail: ODD },
		startedAt: new Date(),
	});
	return id;
}

describe("what the lead acts on is the card as it was written", () => {
	test("board, frontier and task give every field back byte for byte", async () => {
		const u = await start();
		const t = await card(u);
		for (const tool of ["board", "frontier"] as const) {
			const out = (await u.runtime.reads.read(tool, {})) as {
				tasks: { title: string; labels: string[]; owns: string[] }[];
			};
			expect([tool, out.tasks[0]?.title]).toEqual([tool, t.title]);
			expect(out.tasks[0]?.labels).toEqual(t.labels);
			expect(out.tasks[0]?.owns).toEqual(t.owns);
		}
		const one = (await u.runtime.reads.read("task", { id: t.id })) as Record<
			string,
			unknown
		>;
		expect(one.title).toBe(t.title);
		expect(one.body).toBe(t.body);
		expect(one.labels).toEqual(t.labels);
		expect(one.owns).toEqual(t.owns);
		expect(one.acceptance).toEqual(t.criteria);
		// A check longer than a reason's cap is a command: cutting it would be saved by a write back.
		expect(one.verification).toEqual(t.verification);
	});

	test("the run reads and the decisions do too", async () => {
		const u = await start();
		const t = await card(u);
		const id = await ran(u, t.id);
		const label = `${BIN} ${PATH}`;
		const runs = (await u.runtime.reads.read("runs", {})) as {
			runs: { label: string }[];
		};
		expect(runs.runs[0]?.label).toBe(label);
		const report = (await u.runtime.reads.read("run_report", {
			runId: id,
		})) as { run: { label: string }; verify: { detail: string } };
		expect(report.run.label).toBe(label);
		expect(report.verify.detail).toBe(ODD);
		const log = (await u.runtime.reads.read("run_log", { runId: id })) as {
			entries: { text: string }[];
		};
		expect(log.entries[0]?.text).toBe(ODD);
		const diff = (await u.runtime.reads.read("diff", { runId: id })) as {
			diff: string;
		};
		expect(diff.diff).toContain(`+${SHELL}`);
		expect(diff.diff).toContain(`+${BIN}`);
		await u.handle.db.insert(decisions).values({
			ts: new Date(),
			role: "brain",
			taskId: t.id,
			model: "m",
			status: "ok",
			action: "note",
			reason: ODD,
			input: {},
			output: { status: "applied" },
			durationMs: 0,
		});
		const kept = (await u.runtime.reads.read("decisions", {})) as {
			decisions: { reason: string }[];
		};
		expect(kept.decisions[0]?.reason).toBe(ODD);
	});

	test("an acting turn that writes the body it read back leaves it as it was", async () => {
		const u = await start();
		await u.runtime.tick();
		await u.human("tidy the card");
		await u.runtime.tick();
		const turnRunId = u.launched[0]?.runId ?? "";
		const t = await card(u);
		const read = (await u.runtime.reads.read(
			"task",
			{ id: t.id },
			{ turnRunId },
		)) as { body: string; verification: unknown; owns: string[]; rev: number };
		const out = await u.runtime.actions.act({
			turnRunId,
			tool: "update_task",
			args: {
				rationale: "writing back what was read",
				id: t.id,
				baseRev: read.rev,
				patch: { body: read.body, owns: read.owns },
			},
		});
		expect(out.status).toBe("applied");
		const after = await u.tasks.get(t.id);
		expect(after?.body).toBe(t.body);
		expect(after?.owns).toEqual(t.owns);
		expect(after?.verification).toEqual(t.verification);
	});

	test("a field over its cap is still cut, and says so", async () => {
		const u = await start();
		const t = await u.tasks.create(
			{
				title: "t".repeat(900),
				status: "ready",
				body: "b".repeat(30_000),
			},
			{ by: "owner" },
		);
		const one = (await u.runtime.reads.read("task", { id: t.id })) as {
			title: string;
			body: string;
		};
		expect(one.title).toBe(`${"t".repeat(200)}… [title clipped]`);
		expect(one.body).toBe(`${"b".repeat(20_000)}… [clipped]`);
	});
});

describe("the chat model alone reads the card with markers taken out", () => {
	test("its read has no bracket pair and no bar; the same card read to act on is untouched", async () => {
		const prompts: string[] = [];
		const u = await start({
			async complete(prompt: string) {
				prompts.push(prompt);
				const read = /label="read task"/.test(prompt)
					? null
					: /label="read board"/.test(prompt)
						? { tool: "task", args: { id: "MFW-1" } }
						: { tool: "board", args: {} };
				return {
					text: JSON.stringify(
						read ? { read } : { answer: { text: "Seen.", citations: [] } },
					),
				};
			},
		});
		await u.runtime.tick();
		const t = await card(u);
		await u.runtime.chat.ask({ text: "what is on it?", key: "preserve-1" });
		await u.runtime.chat.settled();
		const blocks = [
			...(prompts.at(-1) ?? "").matchAll(
				/<data-([0-9a-f]+) label="read [a-z]+"[^>]*>\n([\s\S]*?)\n<\/data-\1>/g,
			),
		].map((m) => m[2] ?? "");
		expect(blocks).toHaveLength(2);
		for (const b of blocks) {
			expect(b).toContain("((bin))");
			expect(b).not.toContain(BIN);
			expect(b).not.toMatch(/[|｜［］]/u);
		}
		const one = (await u.runtime.reads.read("task", { id: t.id })) as {
			body: string;
		};
		expect(one.body).toBe(t.body);
	});

	test("hidden characters are gone from its read before the cap counts", async () => {
		const u = await start();
		const t = await u.tasks.create(
			{
				title: `${cp(0x200b).repeat(5_000)}visible words`,
				status: "ready",
			},
			{ by: "owner" },
		);
		const chat = (await u.runtime.reads.read(
			"task",
			{ id: t.id },
			{ forChat: true },
		)) as { title: string };
		expect(chat.title).toBe("visible words");
	});
});
