import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openProjectDb, type ProjectDbHandle } from "@mfw/db/client";
import { decisions } from "@mfw/db/schema";
import { recordHumanAction } from "../src/human-actions.ts";

/**
 * Audit rows under load: every one is written, each caller gets its own row's
 * id, and rows that wait for the writer together share one transaction instead
 * of each adding its own to the queue every other call waits in.
 */

async function withDb(
	fn: (handle: ProjectDbHandle, transactions: () => number) => Promise<void>,
) {
	const dir = await mkdtemp(join(tmpdir(), "mfw-audit-"));
	const real = await openProjectDb(dir);
	let count = 0;
	const handle: ProjectDbHandle = {
		...real,
		withTx: (work) => {
			count++;
			return real.withTx(work);
		},
	};
	try {
		await fn(handle, () => count);
	} finally {
		real.close();
		await rm(dir, { recursive: true, force: true });
	}
}

describe("audit writes under load", () => {
	test("600 at once: none lost, ids are each caller's own, few transactions", () =>
		withDb(async (handle, transactions) => {
			const ids = await Promise.all(
				Array.from({ length: 600 }, async (_, i) => {
					// The call's own write, as a mutation makes before its audit.
					await handle.withTx(async () => {});
					return recordHumanAction(
						{ handle },
						{ by: "human", action: "tasks.update", taskId: `T-${i}` },
					);
				}),
			);
			const rows = await handle.db.select().from(decisions);
			expect(rows).toHaveLength(600);
			const byId = new Map(rows.map((r) => [r.id, r.taskId]));
			expect(ids.map((id) => byId.get(id as number))).toEqual(
				Array.from({ length: 600 }, (_, i) => `T-${i}`),
			);
			// 600 for the calls themselves, and only a handful for their audits.
			expect(transactions() - 600).toBeLessThan(30);
		}));

	test("one row that cannot be written does not take its neighbours with it", () =>
		withDb(async (handle) => {
			const circular: Record<string, unknown> = {};
			circular.self = circular;
			const ids = await Promise.all(
				["a", "b", "c"].map((taskId) =>
					recordHumanAction(
						{ handle },
						{
							by: "human",
							action: "tasks.update",
							taskId,
							...(taskId === "b" ? { input: circular } : {}),
						},
					),
				),
			);
			expect(ids[1]).toBeNull();
			const rows = await handle.db.select().from(decisions);
			expect(rows.map((r) => r.taskId).sort()).toEqual(["a", "c"]);
		}));

	test("waits for a transaction that is open, and is then written", () =>
		withDb(async (handle) => {
			let release!: () => void;
			const held = new Promise<void>((resolve) => {
				release = resolve;
			});
			const open = handle.withTx(async () => {
				await held;
			});
			const write = recordHumanAction(
				{ handle },
				{ by: "human", action: "tasks.update" },
			);
			await Bun.sleep(50);
			release();
			await open;
			expect(await write).toBeNumber();
		}));
});
