/**
 * A desk's name as the shell draws it: its short form, with nothing in it that
 * cannot be seen, cut by code points. A name is limited when a desk is attached
 * now, but desks attached before have any length, and one of 600 characters
 * must not size a menu or be read out whole by a screen reader.
 */
import { cap, sanitizeName } from "@mfw/daemon/lead/quote-data";
import { deskName } from "../lead/deskName";

/** On a tab of the strip. */
const DESK_TAB_CHARS = 24;
/** In a list of desks: More's menu, Home, the notes, a lead's heading. */
export const DESK_LIST_CHARS = 40;
/** The whole name, where it is given besides the label: a tooltip, a screen reader's text, a region's name. */
const DESK_FULL_CHARS = 120;

export const deskLabel = (
	project: string,
	all: readonly string[],
	max: number = DESK_TAB_CHARS,
): string => cap(sanitizeName(deskName(project, all)), max);

export const deskFullName = (project: string): string =>
	cap(sanitizeName(project), DESK_FULL_CHARS);
