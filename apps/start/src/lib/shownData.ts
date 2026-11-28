/**
 * Text that someone else wrote, as a screen shows it. Nothing invisible or
 * directional survives: with a right-to-left override `gnp.exe` is drawn as
 * `exe.png`, on the screen where the work is judged.
 *
 * Two places apply it:
 *  - `cleanDisplayFields`, on everything the daemon sends (`makeTRPCClient`),
 *    for the fields that are only ever read by a person. Every old page, its
 *    headings, tooltips, labels for screen readers and the tab title read
 *    those, so none of them has to remember.
 *  - `shown`, where a page prints a name that is also a key: a branch, a file
 *    path, an attachment's name. The key itself stays byte for byte.
 *
 * What a person edits or reads as content (a description, a spec, a file, a
 * diff) is left exactly as it is.
 */

import { stripInvisible } from "@mfw/daemon/lead/quote-data";

/** `text` without anything unseen. Line breaks, tabs and spacing stay. A
 *  missing value stays missing, so a screen's own fallback still applies. */
export const shown = <T extends string | null | undefined>(text: T): T =>
	(typeof text === "string" ? stripInvisible(text) : text) as T;

/**
 * Field names that hold words for a person and are never sent back to find
 * anything. A name used as a key (`name`, `branch`, `path`, `id`, `ref`) does
 * not belong here.
 */
export const DISPLAY_FIELDS: ReadonlySet<string> = new Set([
	"acceptanceCriteria",
	"agentType",
	"author",
	"criteria",
	"criterion",
	"detail",
	"error",
	"lastMessage",
	"message",
	"goal",
	"headline",
	"label",
	"labels",
	"parentTitle",
	"question",
	"reason",
	"runLabel",
	"subject",
	"summary",
	"taskTitle",
	"title",
]);

/** Inside a criteria list, an item's words. */
const ITEM_FIELDS: ReadonlySet<string> = new Set(["text"]);

const isPlain = (value: object): boolean => {
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
};

/**
 * `data` with every display field cleaned, at any depth. What nothing changes
 * is returned as it was, the same object, so caches and comparisons that go by
 * identity are not disturbed. Only plain objects and arrays are entered.
 */
export function cleanDisplayFields<T>(data: T): T {
	return walk(data, false, false) as T;
}

function walk(value: unknown, display: boolean, criteria: boolean): unknown {
	if (typeof value === "string") return display ? shown(value) : value;
	if (value === null || typeof value !== "object") return value;
	if (Array.isArray(value)) {
		let changed = false;
		const out = value.map((item) => {
			const next = walk(item, display, criteria);
			if (next !== item) changed = true;
			return next;
		});
		return changed ? out : value;
	}
	if (!isPlain(value)) return value;
	let out: Record<string, unknown> | null = null;
	for (const [key, item] of Object.entries(value)) {
		const next = walk(
			item,
			DISPLAY_FIELDS.has(key) || (criteria && ITEM_FIELDS.has(key)),
			key === "criteria" || key === "acceptanceCriteria",
		);
		if (next === item) continue;
		out ??= { ...(value as Record<string, unknown>) };
		out[key] = next;
	}
	return out ?? value;
}
