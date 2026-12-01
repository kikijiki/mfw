import { expect } from "bun:test";
import type { InboxItem } from "@mfw/daemon/inbox";
import { redHold } from "../../daemon/src/merge-holds.ts";
import type { RepairHarness } from "./repair-task-harness.ts";

/** What the owner can reach about a hold, through the same routes the desk
 *  uses: for the tests of "every merge hold shows its way out". */

/** The owner's notes, as every screen reads them. */
export async function ownerNotes(h: RepairHarness): Promise<InboxItem[]> {
	const listed = (await h.f.query("inbox.list", {})) as { items: InboxItem[] };
	return listed.items.filter((i) => i.project === "demo");
}

/** Everything the owner can press to put the red branch's notes away: the
 *  note's own dismissal and the escalation card's, with its reason. */
export async function dismissTheRed(h: RepairHarness): Promise<number> {
	let pressed = 0;
	for (const note of await ownerNotes(h)) {
		if (note.kind !== "main_red") continue;
		await h.f.ok("inbox.dismiss", { itemId: note.id });
		pressed++;
	}
	const open = (await h.f.query("sessions.open", {})) as {
		id: string;
		source: string;
	}[];
	for (const session of open) {
		if (session.source !== "main_red") continue;
		await h.f.ok("sessions.resolve", {
			id: session.id,
			resolution: "dismissed",
			reason: "seen",
		});
		pressed++;
	}
	return pressed;
}

/** While the queue holds for a red branch, the note that carries Stop is in
 *  front of the owner, neither set aside nor gone, and its Stop answers. */
export async function redWayOut(h: RepairHarness): Promise<void> {
	// The reading the queue holds on.
	if (!(await redHold(h.f.svc.handle.db))) return;
	const red = (await ownerNotes(h)).filter((i) => i.kind === "main_red");
	expect(red).toHaveLength(1);
	const [note] = red;
	expect(note?.deferred).toBeUndefined();
	const key = note?.redFor?.[0]?.key;
	expect(typeof key).toBe("string");
	const preview = (await h.f.query("tasks.stopRequiringPreview", { key })) as {
		key?: string;
	} | null;
	expect(preview?.key).toBe(key as string);
}
