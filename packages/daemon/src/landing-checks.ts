import { stripInvisible } from "./lead/quote-data.ts";
import type { VerificationPlan } from "./tasks/types.ts";

/**
 * The checks a landing runs, as one value: what an approval carries and the
 * only thing the merge queue is given to verify with. Pure and client-safe.
 */
export interface LandingChecks {
	/** The project's merge checks, then the task's own. Null: nothing to run. */
	plan: VerificationPlan | null;
	/** The wrapper every `run` check is started through, or none. */
	prefix: string | null;
}

/** What the project's settings add to every task's checks. */
export interface ProjectChecks {
	mergeChecks: VerificationPlan | null;
	checkPrefix: string | null;
}

/** Project-wide merge checks followed by focused task checks. A task can
 *  strengthen project policy but can never replace it. */
export function combinedPlan(
	project: VerificationPlan | null,
	task: VerificationPlan | null,
): VerificationPlan | null {
	const checks = [] as VerificationPlan["checks"];
	const seen = new Set<string>();
	for (const plan of [project, task]) {
		for (const check of plan?.checks ?? []) {
			const key = JSON.stringify(check);
			if (seen.has(key)) continue;
			seen.add(key);
			checks.push(check);
		}
	}
	return checks.length > 0 ? { verifier: "deterministic", checks } : null;
}

/** Who changed a task's or the project's checks, in the host's words. */
export const CHECK_AUTHORS = {
	owner: "you",
	reviewer: "the reviewer",
	token: "an API token",
	lead: "the lead",
	unnamed: "someone other than you",
	outside: "an edit outside mfw",
} as const;

/** One piece of a command as a person is shown it. */
interface ShownPiece {
	/** The characters as they are; empty for one that cannot be seen. */
	text: string;
	/** Set for a character that is not plain ASCII: its code, as `U+0430`. */
	code: string | null;
}

const codeOf = (ch: string): string =>
	`U+${(ch.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}`;

/**
 * A command or a path as a person must see it before approving it: every
 * character that is not plain ASCII is named by its code, so a Cyrillic letter
 * does not pass for the Latin one it is drawn like, and every character that
 * cannot be seen is its code alone. Removing one would show
 * `test ! -e poison` for a command that looks for another file. A `[` that
 * would start a written code is named too, so no two values read the same.
 */
export function shownPieces(value: string): ShownPiece[] {
	const chars = Array.from(value);
	const out: ShownPiece[] = [];
	let plain = "";
	const flush = () => {
		if (plain) out.push({ text: plain, code: null });
		plain = "";
	};
	for (const [i, ch] of chars.entries()) {
		const ascii = (ch >= " " && ch <= "~") || ch === "\n";
		const forged = ch === "[" && chars[i + 1] === "U" && chars[i + 2] === "+";
		if (ascii && !forged) {
			plain += ch;
			continue;
		}
		flush();
		// A control character or a line separator is its code alone: printed, a
		// carriage return would write over what stands before it.
		const unseen =
			forged || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(ch) || stripInvisible(ch) !== ch;
		out.push({ text: unseen ? "" : ch, code: codeOf(ch) });
	}
	flush();
	return out;
}

/** `shownPieces` as one line of text: each code in brackets after its glyph. */
export const revealHidden = (value: string): string =>
	shownPieces(value)
		.map((p) => (p.code === null ? p.text : `${p.text}[${p.code}]`))
		.join("");

/** A command with the exit code it is expected to end with: what a check runs
 *  and what counts as its success, so what an approval to reuse it is of. */
export interface CommandRun {
	run: string;
	exit: number;
}

/** One value for the pair, byte for byte. */
export const runKey = (c: CommandRun): string =>
	JSON.stringify([c.run, c.exit]);

/** The commands kept with a held call, as stored; nothing of another shape. */
export function heldRuns(effects: unknown): CommandRun[] {
	const commands = (effects as { commands?: unknown } | null)?.commands;
	return Array.isArray(commands)
		? commands.flatMap((c) => {
				const { run, exit } = (c ?? {}) as Partial<CommandRun>;
				return typeof run === "string" && Number.isInteger(exit)
					? [{ run, exit: exit as number }]
					: [];
			})
		: [];
}

/** The longest command, in code points, that is shown whole to be approved. */
export const SHOWN_WHOLE = 4000;
/** How much of a longer one is shown. */
const SHOWN_HEAD = 400;

/** What the owner is shown of a command they are asked about: all of it, or its
 *  start. `more` counts the characters left out: said beside the command, never
 *  in it. One not shown whole cannot be approved for reuse. */
export function shownCommand(command: string): {
	value: string;
	whole: boolean;
	more: number;
} {
	const points = Array.from(command);
	return points.length <= SHOWN_WHOLE
		? { value: command, whole: true, more: 0 }
		: {
				value: points.slice(0, SHOWN_HEAD).join(""),
				whole: false,
				more: points.length - SHOWN_HEAD,
			};
}

/** A stored snapshot, or null when there is none that can be run as written. */
export function readLandingChecks(value: unknown): LandingChecks | null {
	const v = value as Partial<LandingChecks> | null | undefined;
	if (!v || (v.prefix !== null && typeof v.prefix !== "string")) return null;
	if (v.plan === null) return { plan: null, prefix: v.prefix };
	const checks: unknown = v.plan?.checks;
	if (!Array.isArray(checks) || checks.length === 0) return null;
	return checks.every(runnable)
		? { plan: v.plan as VerificationPlan, prefix: v.prefix }
		: null;
}

/** Whether a saved check says everything the verifier needs, in the right types. */
function runnable(check: unknown): boolean {
	if (!check || typeof check !== "object") return false;
	const c = check as Record<string, unknown>;
	if (
		c.timeout !== undefined &&
		!(typeof c.timeout === "number" && c.timeout > 0)
	)
		return false;
	if ("run" in c) return isText(c.run) && Number.isInteger(c.expect_exit);
	if ("files_exist" in c)
		return (
			Array.isArray(c.files_exist) &&
			c.files_exist.length > 0 &&
			c.files_exist.every(isText)
		);
	return typeof c.diff_against_base === "boolean";
}

const isText = (value: unknown): boolean =>
	typeof value === "string" && value !== "";
