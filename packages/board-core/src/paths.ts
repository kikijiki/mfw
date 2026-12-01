import { z } from "zod";
import type { RefusalCode } from "./refusal-text.ts";

/**
 * `board.yaml` is repository content, so a value in it that names a file or a
 * folder is judged when it is loaded: it must stay inside the folder it is
 * relative to. (`confined.ts` then holds the same line on the real file system,
 * where a link could still lead out.)
 */
function insidePathProblem(
	value: string,
	opts: { rootItself?: boolean } = {},
): RefusalCode | null {
	if (/\p{Cc}/u.test(value)) return "unusable-name";
	if (value.startsWith("/")) return "outside-path";
	const segments = value.split("/").filter((s) => s !== "" && s !== ".");
	if (segments.includes("..")) return "outside-path";
	if (segments.some((s) => [".git", ".mfw"].includes(s.toLowerCase()))) {
		return "off-limits";
	}
	if (segments.length === 0 && !opts.rootItself) return "not-a-file";
	return null;
}

/**
 * A `board.yaml` path that must stay inside the folder it is relative to. What
 * it finds travels with the issue, so the loader raises it as a refusal: the
 * value is the repository's, and never part of the message.
 */
export const insidePath = (opts: { rootItself?: boolean } = {}) =>
	z
		.string()
		.min(1)
		.superRefine((value, ctx) => {
			const refused = insidePathProblem(value, opts);
			if (refused) {
				ctx.addIssue({
					code: "custom",
					message: "a path here must stay inside the board folder",
					params: { refused, value },
				});
			}
		});

/** `id.sequence` names the file the shared id counter is kept in. */
export const SEQUENCE_NAME_RE = /^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
