import { readFile } from "node:fs/promises";
import { jsonErrorPosition, type TextPosition } from "./json-position.ts";

/** A hand-edited host file that cannot be used, and where it goes wrong when it is not JSON. */
export interface BrokenHostFile {
	path: string;
	at: TextPosition | null;
}

/** `read` is the file's own loader: it throws for a file it cannot use. Never reads out its text. */
export async function brokenHostFiles(
	files: readonly { path: string; read: () => Promise<unknown> }[],
): Promise<BrokenHostFile[]> {
	const broken: BrokenHostFile[] = [];
	for (const file of files) {
		try {
			await file.read();
		} catch {
			const raw = await readFile(file.path, "utf8").catch(() => null);
			let at: TextPosition | null = null;
			if (raw !== null) {
				try {
					JSON.parse(raw);
				} catch {
					at = jsonErrorPosition(raw);
				}
			}
			broken.push({ path: file.path, at });
		}
	}
	return broken;
}
