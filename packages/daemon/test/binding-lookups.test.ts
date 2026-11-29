/**
 * What a copy of a project's database names on this machine beside the host
 * ledger: the lead's stored conversation (by session id) and spend charges (by
 * run or row id). Both are filed under the binding, so a copy that carries the
 * original's ids reaches nothing of the original's.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { openProjectDb, type ProjectDbHandle } from "@mfw/db/client";
import { brainSessions, spendLedger } from "@mfw/db/schema";
import { boot } from "../src/boot.ts";
import {
	BRAIN_TRANSCRIPT_DIR,
	brainTranscriptStore,
	commitBrainTranscript,
	restoreBrainTranscript,
} from "../src/containment/brain-transcript.ts";
import { silentLogger } from "../src/log.ts";
import {
	type BudgetWindowRef,
	BudgetWindows,
	type Ledger,
} from "../src/resources/budget-windows.ts";
import {
	openResourceStore,
	type ResourceStore,
} from "../src/resources/store.ts";
import type { Orchestrator } from "../src/services.ts";
import {
	cleanDirs,
	copyKnownBefore,
	repo,
	seedLegacy,
	temp,
} from "./support/legacy-upgrade.ts";

const running: Orchestrator[] = [];
const open: { close(): void }[] = [];
afterEach(async () => {
	for (const o of running.splice(0)) await o.shutdown().catch(() => {});
	for (const h of open.splice(0)) h.close();
	await cleanDirs();
});

const SESSION = "01J0000000000000000000SESS";
const SAID = "ORIGINAL PRIVATE CONVERSATION\n";

/** A turn's private state holding one transcript, as a finished turn leaves it. */
async function turnState(text: string): Promise<string> {
	const turn = await temp("p-turn-");
	await mkdir(join(turn, BRAIN_TRANSCRIPT_DIR.claude), { recursive: true });
	await writeFile(join(turn, BRAIN_TRANSCRIPT_DIR.claude, "s.jsonl"), text);
	return turn;
}

describe("the lead's stored conversation, with a copy the older version ran", () => {
	async function twins() {
		const home = await temp("mfw-up-home-");
		const root = await repo();
		await seedLegacy(home, root, async (legacy) => {
			await legacy.run({ runId: "R1", semaphores: ["serial"] });
		});
		const db = await openProjectDb(join(root, ".mfw"));
		await db.db.insert(brainSessions).values({
			id: SESSION,
			scope: { kind: "project" },
			status: "idle",
			harness: "claude-cli",
			model: "sonnet",
			nativeHost: "h",
			generation: 0,
			generationStartedAt: new Date(),
			cursor: 0,
			createdAt: new Date(),
		});
		db.close();
		const copy = await copyKnownBefore(home, root);
		const o = await boot({
			projects: [
				{ name: "original", root },
				{ name: "copy", root: copy },
			],
			mfwHome: home,
			log: silentLogger(),
			autostart: false,
			hostLiveness: { inspect: async () => "live" },
		});
		running.push(o);
		return { home, o };
	}

	test("is never restored into the copy, nor overwritten or deleted by it", async () => {
		const { home, o } = await twins();
		const [mine, theirs] = ["original", "copy"].map((n) => o.get(n));
		if (!mine || !theirs) throw new Error("both attach");
		// The copy's database names the very same lead session.
		expect((await theirs.brainRuntime.currentSession())?.id).toBe(SESSION);

		const store = brainTranscriptStore(
			home,
			mine.projectRef,
			SESSION,
			"claude",
		);
		expect(
			await commitBrainTranscript(await turnState(SAID), store, "claude"),
		).toBe(true);
		// What a version before this one kept under the session id alone.
		const unowned = join(home, "agents-state", "brain", SESSION, "claude");
		await mkdir(unowned, { recursive: true });
		await writeFile(join(unowned, "transcript.jsonl"), SAID);

		const copied = brainTranscriptStore(
			home,
			theirs.projectRef,
			SESSION,
			"claude",
		);
		expect(await restoreBrainTranscript(copied, await temp("p-state-"))).toBe(
			"none",
		);
		await commitBrainTranscript(
			await turnState("the copy's own\n"),
			copied,
			"claude",
		);
		await theirs.brainRuntime.rollover(SESSION, "context_tokens", {
			provider: "claude-cli",
			model: "sonnet",
		});

		expect(existsSync(copied)).toBe(false);
		expect(await readFile(join(unowned, "transcript.jsonl"), "utf8")).toBe(
			SAID,
		);
		const state = await temp("p-state-");
		expect(await restoreBrainTranscript(store, state)).toBe("restored");
		expect(
			await readFile(
				join(state, BRAIN_TRANSCRIPT_DIR.claude, "s.jsonl"),
				"utf8",
			),
		).toBe(SAID);
	});
});

const NOW = Date.now();
const BOUNDS = { start: NOW - 3_600_000, end: NOW + 3_600_000 };
const CAP: BudgetWindowRef = {
	id: "cap",
	key: "claude-cli",
	kind: "agent",
	scope: "machine",
	window: "day",
	unit: "usd",
	limit: 50,
};
const OPTS = { ceilingOf: () => 1000, now: NOW };

/** A ledger in which one run, whose id a copy shares, has spent `usd`. */
async function ledger(ref: string, usd: number): Promise<Ledger> {
	const handle: ProjectDbHandle = await openProjectDb(await temp("p-db-"));
	open.push(handle);
	await handle.db.insert(spendLedger).values({
		id: "01J000000000000000000SPEND",
		ts: new Date(NOW - 1000),
		kind: "agent",
		accountKey: "claude-cli",
		runId: "01J0000000000000000000RUN1",
		usd,
		estimated: false,
		source: "run_usage",
	});
	return { handle, ref };
}

async function hostStore(): Promise<ResourceStore> {
	const store = await openResourceStore(await temp("p-h-"), {
		processBootId: "p",
		kernelBootId: null,
	});
	open.push(store);
	return store;
}

const [ORIGINAL, COPY] = ["a".repeat(64), "b".repeat(64)];

describe("spend charges a copy's database names by the same ids", () => {
	test("a detached original's charge is not lowered by the copy that stays", async () => {
		const windows = new BudgetWindows(await hostStore());
		// The copy was taken when the run had spent 1; the original went on to 40.
		const original = await ledger(ORIGINAL, 40);
		const copy = await ledger(COPY, 1);
		const used = async (ledgers: Ledger[], ref: string) =>
			(await windows.measure(CAP, BOUNDS, ledgers, ref, OPTS)).used;

		expect(await used([original], ORIGINAL)).toBe(40);
		expect(await used([original, copy], ORIGINAL)).toBe(41);
		expect(await used([copy], COPY)).toBe(41);
		// Nor raised twice by measuring again, in either order.
		expect(await used([copy, original], COPY)).toBe(41);
	});

	test("a charge written before charges named a binding is neither lowered nor counted twice", async () => {
		const store = await hostStore();
		const windows = new BudgetWindows(store);
		const original = await ledger(ORIGINAL, 40);
		// The pool, as the earlier version left it: one row per unit.
		const defined: string[] = [];
		const define = store.definePool.bind(store);
		store.definePool = async (pool) => {
			defined.push(pool.id);
			return define(pool);
		};
		await windows.measure(CAP, BOUNDS, [], ORIGINAL, OPTS);
		const [poolId] = defined;
		if (!poolId) throw new Error("no budget pool");
		await store.syncCharges({
			poolId,
			dimension: "spend",
			projectId: "machine",
			charges: [
				{
					entryKey: `spend:${poolId}:${BOUNDS.start}:01J0000000000000000000RUN1`,
					amount: 40,
					atMs: NOW - 1000,
				},
			],
		});

		expect(
			(await windows.measure(CAP, BOUNDS, [original], ORIGINAL, OPTS)).used,
		).toBe(40);
		const copy = await ledger(COPY, 1);
		expect(
			(await windows.measure(CAP, BOUNDS, [copy], COPY, OPTS)).used,
		).toBeGreaterThanOrEqual(40);
	});

	test("a later project of the same name inherits none of a project's own budget", async () => {
		const windows = new BudgetWindows(await hostStore());
		const own: BudgetWindowRef = { ...CAP, scope: "project" };
		const first = await ledger(ORIGINAL, 40);
		expect(
			(await windows.measure(own, BOUNDS, [first], ORIGINAL, OPTS)).used,
		).toBe(40);
		const fresh = await openProjectDb(await temp("p-db-"));
		open.push(fresh);
		expect(
			(
				await windows.measure(
					own,
					BOUNDS,
					[{ handle: fresh, ref: COPY }],
					COPY,
					OPTS,
				)
			).used,
		).toBe(0);
	});
});
