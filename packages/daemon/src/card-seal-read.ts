import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import type { CardSeal } from "./card-seal.ts";

/** The seal of the file at `path` as it is now; null when there is none. */
export async function readCardSeal(path: string): Promise<CardSeal | null> {
	try {
		// Content first: a write between the two reads leaves a seal that
		// matches nothing, never one that passes for the new content.
		const content = await readFile(path);
		const info = await stat(path, { bigint: true });
		return {
			hash: createHash("sha256").update(content).digest("hex"),
			ino: String(info.ino),
			size: Number(info.size),
			mtimeNs: String(info.mtimeNs),
			ctimeNs: String(info.ctimeNs),
		};
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw e;
	}
}
