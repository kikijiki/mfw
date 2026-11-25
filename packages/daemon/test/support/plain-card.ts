import { InboxService } from "../../src/inbox.ts";

/**
 * Every item the real inbox lists in this file carries a card with a template
 * of its own, whose words hold no id and no key of the item. The invariant
 * rides on `list()`, so each kind seeded by the tests below is covered, and
 * the last test says which kinds that was.
 */
export function installPlainCardCheck(): Set<string> {
	const seenKinds = new Set<string>();
	const realList = InboxService.prototype.list;
	InboxService.prototype.list = async function list(this: InboxService) {
		const items = await realList.call(this);
		for (const i of items) {
			seenKinds.add(i.kind);
			const c = i.card;
			if (!c || c.generic) throw new Error(`no template for ${i.kind}`);
			const words = [
				c.title,
				c.why,
				...c.options.flatMap((o) => [o.label, o.consequence, o.done]),
				...c.facts.flatMap((f) => [f.label, f.value]),
			].join("\n");
			for (const raw of [i.id, i.runId, i.requestId, i.defId, i.taskId]) {
				if (raw && raw.length >= 6 && words.includes(raw))
					throw new Error(`the ${i.kind} card repeats ${raw}`);
			}
			if (/\b(auth_hold|claude-cli|codex-cli)\b/.test(words))
				throw new Error(`the ${i.kind} card shows a slug`);
		}
		return items;
	};
	return seenKinds;
}
