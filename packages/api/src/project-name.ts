import { deskNameKey, unopenableName } from "@mfw/daemon/lead/desk-name";
import {
	hasInvisible,
	sanitizeName,
	sliceWhole,
} from "@mfw/daemon/lead/quote-data";
import { TRPCError } from "@trpc/server";

/** A desk's name, in code points. It labels a tab, titles pages and is part of every desk address. */
const PROJECT_NAME_MAX = 80;

const refuse = (message: string): never => {
	throw new TRPCError({ code: "BAD_REQUEST", message });
};

const UNOPENABLE = "A project’s name can’t be empty or only dots.";

/**
 * The name a desk is attached under: white space normalised (`deskNameKey`),
 * 1 to 80 characters, not only dots, nothing in it that cannot be seen or that
 * turns the text around. The refusal is a sentence for the owner, and never
 * repeats the name. Only attaching checks: desks attached under longer names by
 * older versions load and work as before.
 */
export function checkedProjectName(raw: string): string {
	const typed = raw.trim();
	// Line breaks and tabs are refused here, not quietly made into spaces.
	if (hasInvisible(typed))
		return refuse(
			"A project’s name can’t have characters that can’t be seen, such as line breaks, control or text-direction characters.",
		);
	const name = deskNameKey(typed);
	if (unopenableName(name)) return refuse(UNOPENABLE);
	if (Array.from(name).length > PROJECT_NAME_MAX)
		return refuse(
			`A project’s name can be at most ${PROJECT_NAME_MAX} characters. Give it a shorter name.`,
		);
	return name;
}

/**
 * The name for a desk the caller gave none: its folder's, made to fit by the
 * same rules. The add-project dialog has no name field, so a refusal here would
 * leave the owner no way to attach the folder.
 */
export function nameFromFolder(folder: string): string {
	const fitted = deskNameKey(
		sliceWhole(sanitizeName(folder), PROJECT_NAME_MAX),
	);
	return unopenableName(fitted) ? "project" : fitted;
}

/** `name`, or `name-2`, `name-3` ... for one that is taken, cut so the number still fits. */
export function freeProjectName(
	name: string,
	taken: ReadonlySet<string>,
): string {
	let free = name;
	for (let suffix = 2; taken.has(free); suffix++) {
		const tail = `-${suffix}`;
		free = `${sliceWhole(name, PROJECT_NAME_MAX - tail.length)}${tail}`;
	}
	return free;
}
