import { quoteName } from "@mfw/daemon/lead/quote-data";
import type { Span } from "@mfw/daemon/lead/types";

/**
 * Home's sentence, put together in the browser from every desk's own glance.
 * There is no room brain: each count here is one the desk's host read, so the
 * counts are `host-observed`, and the connecting words claim nothing. A desk's
 * name is anyone's words: it is only ever inside a quotation, sanitised, and
 * never part of a phrase that carries a claim.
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
	counts: {
		working: number;
		needsYou: number;
		reviewsWaiting?: number;
		unfinished?: number;
	} | null;
	/** The lead is stuck or has failed (from the desk's presence inputs). */
	stuck: boolean;
}

const host = (text: string): Span => ({ text, claim: "host-observed" });
const say = (text: string): Span => ({ text, claim: null });

const things = (n: number) => `${n} ${n === 1 ? "thing" : "things"}`;
const agents = (n: number) => `${n} ${n === 1 ? "agent" : "agents"}`;

/** A name's cap inside the sentence. */
const NAME_CHARS = 40;

/** A name as data in a quotation: the screen styles what stands between the two marks as a label. */
const quoted = (name: string): Span[] => [
	say("“"),
	say(quoteName(name, NAME_CHARS) || "unnamed"),
	say("”"),
];

/** “Harbor”, “Harbor” and “Orders”, “Harbor”, “Orders” and “Tidewater”. */
export function joinNames(names: readonly string[]): Span[] {
	return names.flatMap((name, i) => [
		...(i === 0 ? [] : [say(i === names.length - 1 ? " and " : ", ")]),
		...quoted(name),
	]);
}

export function roomLine(desks: readonly RoomDesk[]): Span[] {
	if (desks.length === 0)
		return [say("A blank room. Add a desk and I'll show you who's where.")];

	const spans: Span[] = [];
	const stuck = desks.filter((d) => d.stuck).map((d) => d.name);
	if (stuck.length > 0)
		spans.push(
			say(stuck.length === 1 ? "The lead of " : "The leads of "),
			...joinNames(stuck),
			host(stuck.length === 1 ? " is stuck." : " are stuck."),
		);

	const read = desks.filter((d) => d.counts !== null);
	const working = read.filter((d) => (d.counts?.working ?? 0) > 0);
	const workingTotal = working.reduce(
		(n, d) => n + (d.counts?.working ?? 0),
		0,
	);
	const needsTotal = read.reduce((n, d) => n + (d.counts?.needsYou ?? 0), 0);
	/** The rest of a sentence about these desks, each name a quotation of its own. */
	const across = (on: readonly RoomDesk[]) => [
		...(on.length > 1 || desks.length > 1
			? [say(" across "), ...joinNames(on.map((d) => d.name))]
			: []),
		say("."),
	];
	const named = (on: readonly RoomDesk[]) => [
		say(" in "),
		...joinNames(on.map((d) => d.name)),
		say("."),
	];
	const tally = (key: "reviewsWaiting" | "unfinished") => {
		const on = read.filter((d) => (d.counts?.[key] ?? 0) > 0);
		return { on, total: on.reduce((n, d) => n + (d.counts?.[key] ?? 0), 0) };
	};
	const reviews = tally("reviewsWaiting");
	const open = tally("unfinished");

	if (read.length > 0) {
		const lead = () => (spans.length ? say(" ") : say(""));
		if (workingTotal > 0) {
			spans.push(
				lead(),
				host(`${agents(workingTotal)} at work`),
				...across(working),
			);
		} else if (reviews.total === 0 && open.total === 0) {
			spans.push(lead(), host("Nobody is working right now."));
		}
		if (reviews.total > 0) {
			spans.push(
				lead(),
				host(
					`${reviews.total} ${reviews.total === 1 ? "review waits" : "reviews wait"} for the Codex login`,
				),
				...named(reviews.on),
			);
		}
		// With agents at work, runs on their way in or out need no words here.
		if (workingTotal === 0 && open.total > 0) {
			spans.push(
				lead(),
				host(
					`${open.total} ${open.total === 1 ? "run is" : "runs are"} still open`,
				),
				...named(open.on),
			);
		}
		spans.push(
			say(" "),
			needsTotal > 0
				? host(
						`${things(needsTotal)} ${needsTotal === 1 ? "waits" : "wait"} for you.`,
					)
				: host("Nothing waits for you."),
		);
	}
	if (read.length < desks.length)
		spans.push(
			say(`${spans.length > 0 ? " " : ""}I haven't read `),
			...joinNames(desks.filter((d) => d.counts === null).map((d) => d.name)),
			say(" yet."),
		);
	return spans.filter((s) => s.text !== "");
}
