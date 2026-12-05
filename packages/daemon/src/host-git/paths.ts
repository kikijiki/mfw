import { realpathSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { isAbsence, unlooked } from "@mfw/board-core";

/**
 * realpath that tolerates a missing tail: resolve the nearest existing
 * ancestor. Only a tail proven not to be there is passed over; where a path
 * cannot be followed for another reason it is refused, and not spelled by guess.
 */
export function resolveReal(p: string): string {
	const abs = resolve(p);
	const tail: string[] = [];
	let cur = abs;
	for (;;) {
		try {
			return join(realpathSync(cur), ...tail.reverse());
		} catch (e) {
			if (!isAbsence(e, cur)) throw unlooked(cur, e, "git-lookup");
			const parent = dirname(cur);
			if (parent === cur) return abs;
			tail.push(basename(cur));
			cur = parent;
		}
	}
}

export function isUnder(path: string, root: string): boolean {
	const p = resolveReal(path);
	const r = resolveReal(root);
	return p === r || p.startsWith(r.endsWith(sep) ? r : r + sep);
}
