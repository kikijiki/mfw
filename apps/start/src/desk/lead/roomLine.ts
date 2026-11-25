import type { Span } from "@mfw/daemon/lead/types";

/**
 * Home's sentence, put together in the browser from every desk's own glance.
 * There is no room brain: each count here is one the desk's host read, so the
 * counts are `host-observed`, and the connecting words claim nothing.
 *
 * Three rules keep it honest:
 *  - it never says "calm" or "quiet": a desk in trouble comes first, by name;
 *  - it states counts only, never an outcome, so it uses no strong status word;
 *  - a desk whose glance has not arrived is not counted as zero: it is named as
 *    not read yet.
 */
export interface RoomDesk {
	/** The short name to speak. */
	name: string;
	/** Null while this desk's glance is unread. */
	counts: { working: number; needsYou: number } | null;
	/** The lead is stuck or has failed (from the desk's presence inputs). */
	stuck: boolean;
}

const host = (text: string): Span => ({ text, claim: "host-observed" });
const say = (text: string): Span => ({ text, claim: null });

const things = (n: number) => `${n} ${n === 1 ? "thing" : "things"}`;
const agents = (n: number) => `${n} ${n === 1 ? "agent" : "agents"}`;

/** "Harbor", "Harbor and Orders", "Harbor, Orders and Tidewater". */
export function joinNames(names: readonly string[]): string {
	if (names.length <= 1) return names[0] ?? "";
	return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

export function roomLine(desks: readonly RoomDesk[]): Span[] {
	if (desks.length === 0)
		return [say("A blank room. Add a desk and I'll show you who's where.")];

	const spans: Span[] = [];
	const stuck = desks.filter((d) => d.stuck).map((d) => d.name);
	if (stuck.length > 0)
		spans.push(
			host(
				`${joinNames(stuck)}${stuck.length === 1 ? "'s lead is" : "'s leads are"} stuck.`,
			),
		);

	const read = desks.filter((d) => d.counts !== null);
	const working = read.filter((d) => (d.counts?.working ?? 0) > 0);
	const workingTotal = working.reduce(
		(n, d) => n + (d.counts?.working ?? 0),
		0,
	);
	const needsTotal = read.reduce((n, d) => n + (d.counts?.needsYou ?? 0), 0);

	if (read.length > 0) {
		if (workingTotal > 0) {
			spans.push(
				spans.length ? say(" ") : say(""),
				host(`${agents(workingTotal)} at work`),
				say(
					working.length > 1 || desks.length > 1
						? ` across ${joinNames(working.map((d) => d.name))}.`
						: ".",
				),
			);
		} else {
			spans.push(
				spans.length ? say(" ") : say(""),
				host("Nobody is working right now."),
			);
		}
		spans.push(
			say(" "),
			needsTotal > 0
				? host(`${things(needsTotal)} wait for you.`)
				: host("Nothing waits for you."),
		);
	}
	if (read.length < desks.length)
		spans.push(
			say(
				`${spans.length > 0 ? " " : ""}I haven't read ${joinNames(
					desks.filter((d) => d.counts === null).map((d) => d.name),
				)} yet.`,
			),
		);
	return spans.filter((s) => s.text !== "");
}
