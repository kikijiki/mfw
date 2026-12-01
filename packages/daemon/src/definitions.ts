import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";
import {
	type ConfinedDir,
	errorText,
	isRefusedPath,
	repoFiles,
	treeFiles,
} from "@mfw/board-core";
import { splitFrontmatter } from "@mfw/core/frontmatter";
import { MAX_PROJECT_FILE_BYTES } from "./containment/safe-file.ts";
import type { Logger } from "./log.ts";

/**
 * Shared loader for a directory of markdown definitions: scan, split
 * frontmatter, validate the id, hand off to a per-kind `parse` callback.
 *
 * Files are isolated: a bad one is quarantined with a human-readable reason
 * (and logged) without stopping the others.
 *
 * The content hash is over the raw file bytes (what the trigger arming record
 * pins), so a prose-body change also invalidates approval.
 */

export interface QuarantinedDefinition {
	/** File name within the definitions directory. */
	file: string;
	/** The id, when one could be read at all. */
	id: string | null;
	reason: string;
}

export interface DefinitionSource {
	file: string;
	id: string;
	/** Exact file content, retained by consumers that need an approval diff. */
	raw: string;
	/** Frontmatter as a mapping; `{}` when the file had none worth reading. */
	fm: Record<string, unknown>;
	/** Everything after the frontmatter, trimmed. */
	body: string;
	/** `sha256:<hex>` over the file's exact bytes. */
	hash: string;
}

export interface DefinitionLoad<T> {
	defs: T[];
	quarantined: QuarantinedDefinition[];
}

export interface DefinitionLoaderDeps<T> {
	/** Absolute path to the definitions directory; created if absent unless `create` is false. */
	dir: string;
	/** False for a reader that must make no write attempt. */
	create?: boolean;
	/** The id grammar. */
	idRe: RegExp;
	/** Names this kind in log lines and quarantine reasons ("lifetime"). */
	kind: string;
	log: Logger;
	/** Turn a validated source into a definition. Return `null` to quarantine generically; throw to quarantine with the message. */
	parse: (src: DefinitionSource) => T | null;
}

export function hashDefinition(raw: string): string {
	return `sha256:${createHash("sha256").update(raw, "utf8").digest("hex")}`;
}

/**
 * `<repo>/.mfw/<kind>` is read as files the repository carries; any other
 * folder is held to the folder it is in (which also lets the load create it).
 */
function definitionFiles(dir: string): ConfinedDir {
	const state = dirname(dir);
	return basename(state) === ".mfw"
		? repoFiles(dirname(state))
		: treeFiles(state);
}

/** The file's text, or null unless it is a small regular file itself. */
async function definitionText(
	folder: ConfinedDir,
	path: string,
): Promise<string | null> {
	try {
		const st = await folder.lstat(path);
		if (!st.isFile() || st.size > MAX_PROJECT_FILE_BYTES) return null;
		return await folder.readText(path);
	} catch (e) {
		if (isRefusedPath(e)) throw e;
		return null;
	}
}

export class DefinitionLoader<T> {
	constructor(private readonly deps: DefinitionLoaderDeps<T>) {}

	async load(): Promise<DefinitionLoad<T>> {
		const { dir, log, kind } = this.deps;
		const folder = definitionFiles(dir);
		const out: DefinitionLoad<T> = { defs: [], quarantined: [] };
		let files: string[];
		try {
			if (this.deps.create !== false) await folder.mkdir(dir);
			files = (await folder.readdir(dir)).map((e) => e.name);
		} catch (e) {
			if (isRefusedPath(e)) {
				// The whole folder leads elsewhere: reported like a bad definition,
				// so it is never silently "no definitions".
				log.warn({ err: e }, `${kind} definitions were refused`);
				out.quarantined.push({ file: ".", id: null, reason: errorText(e) });
			} else if (this.deps.create !== false) {
				const code = (e as NodeJS.ErrnoException).code;
				if (code !== "ENOENT") throw e;
			}
			return out; // no directory (and mkdir could not make one): no definitions
		}
		for (const file of files.sort()) {
			if (!file.endsWith(".md")) continue;
			let id: string | null = null;
			try {
				// A cloned repository controls this path: it may be a link or a FIFO.
				const raw = await definitionText(folder, join(dir, file));
				if (raw === null) {
					throw new Error(
						`${kind} definition must be a regular file of at most ${MAX_PROJECT_FILE_BYTES} bytes`,
					);
				}
				const { data, body } = splitFrontmatter(raw);
				const fm = (data ?? {}) as Record<string, unknown>;
				id = String(fm.id ?? file.replace(/\.md$/, ""));
				if (!this.deps.idRe.test(id)) {
					const reason = `${kind} id must match ${this.deps.idRe.source}, skipped`;
					log.warn({ file, id }, reason);
					out.quarantined.push({ file, id, reason });
					continue;
				}
				const def = this.deps.parse({
					file,
					id,
					raw,
					fm,
					body: body.trim(),
					hash: hashDefinition(raw),
				});
				if (def === null) {
					out.quarantined.push({
						file,
						id,
						reason: `${kind} definition was rejected`,
					});
					continue;
				}
				out.defs.push(def);
			} catch (e) {
				const reason = errorText(e);
				log.warn({ err: e, file }, `${kind} definition is malformed, skipped`);
				out.quarantined.push({ file, id, reason });
			}
		}
		return out;
	}
}
