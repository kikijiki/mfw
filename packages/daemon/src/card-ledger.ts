import type { ProjectDbHandle } from "@mfw/db/client";
import { engineKv } from "@mfw/db/schema";
import { eq, like } from "drizzle-orm";
import { sameCard } from "./card-seal.ts";
import { readCardSeal } from "./card-seal-read.ts";
import { mergeApprovalKey, readMergeApproval } from "./merge-approval.ts";

/**
 * Which rewrites of an approved card were the daemon's own.
 *
 * Every card the daemon writes goes through one function of the board store
 * (`BoardStore.aroundWrite`): field edits, status changes, claims and releases,
 * a parent's `children` list. This wraps it. An approval sealed to the card as
 * it stood just before a write is re-sealed to what the write left; any other
 * approval keeps its seal, so a card that was changed outside the daemon stays
 * changed whatever the daemon writes on top.
 *
 * `exclusive` also serializes the two readers that must not see half of that:
 * taking an approval's seal, and comparing it. Nothing run under it may write a
 * card. A crash between a write and its new seal leaves the approval reading as
 * changed: the owner approves again.
 */
export class CardLedger {
	private tail: Promise<unknown> = Promise.resolve();

	constructor(
		private readonly handle: ProjectDbHandle,
		/** Throws for a card that may not be written now. Asked under this
		 *  ledger, so a final check reads either the card before the write, with
		 *  the write then refused, or the card after it. */
		private readonly refuse: (path: string) => void = () => {},
	) {}

	exclusive<T>(fn: () => Promise<T>): Promise<T> {
		const next = this.tail.then(fn);
		this.tail = next.catch(() => {});
		return next;
	}

	readonly aroundWrite = (
		path: string,
		write: () => Promise<void>,
	): Promise<void> =>
		this.exclusive(async () => {
			this.refuse(path);
			const sealed = await this.handle.db
				.select()
				.from(engineKv)
				.where(like(engineKv.key, `${mergeApprovalKey("")}%`));
			if (sealed.length === 0) return write();
			const before = await readCardSeal(path);
			const followed = sealed.filter((row) =>
				sameCard(readMergeApproval(row.value)?.card ?? null, before),
			);
			await write();
			if (followed.length === 0) return;
			const after = await readCardSeal(path);
			await this.handle.withTx(async (tx) => {
				for (const { key } of followed) {
					const [row] = await tx
						.select()
						.from(engineKv)
						.where(eq(engineKv.key, key));
					const approval = readMergeApproval(row?.value);
					// Gone, or re-sealed since: this write has nothing to say about it.
					if (!approval || !sameCard(approval.card, before)) continue;
					await tx
						.update(engineKv)
						.set({
							value: { ...approval, card: after },
							updatedAt: new Date(),
						})
						.where(eq(engineKv.key, key));
				}
			});
		});
}
