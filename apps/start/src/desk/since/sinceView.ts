import type { Moment, Since } from "@mfw/daemon/lead/types";
import { leftWhen } from "../lead/leftWhen";

/**
 * What the since screen draws, worked out from the server's story. Pure: the
 * clock and the zone are passed in, so every line here is a function of its
 * arguments (the screen's tests pin both).
 */

const pad = (n: number) => String(n).padStart(2, "0");
const DAYS = [
	"Sunday",
	"Monday",
	"Tuesday",
	"Wednesday",
	"Thursday",
	"Friday",
	"Saturday",
] as const;
const MONTHS = [
	"Jan",
	"Feb",
	"Mar",
	"Apr",
	"May",
	"Jun",
	"Jul",
	"Aug",
	"Sep",
	"Oct",
	"Nov",
	"Dec",
] as const;
const DAY_MS = 86_400_000;

/** Minutes east of UTC on this device, the zone `lead.since` folds hours in. */
export function deviceZone(): number {
	return -new Date().getTimezoneOffset();
}

/** The time of day in the zone, "18:40". */
export function clock(at: number, zone: number): string {
	const t = new Date(at + zone * 60_000);
	return `${pad(t.getUTCHours())}:${pad(t.getUTCMinutes())}`;
}

const dayIndex = (at: number, zone: number) =>
	Math.floor((at + zone * 60_000) / DAY_MS);

/** "Today", "Yesterday", "Tuesday" inside the week, "3 Nov" beyond it. */
export function dayLabel(at: number, now: number, zone: number): string {
	const ago = dayIndex(now, zone) - dayIndex(at, zone);
	if (ago <= 0) return "Today";
	if (ago === 1) return "Yesterday";
	const t = new Date(at + zone * 60_000);
	if (ago < 7) return DAYS[t.getUTCDay()] ?? "";
	return `${t.getUTCDate()} ${MONTHS[t.getUTCMonth()]}`;
}

export type Row =
	| { type: "day"; key: string; label: string }
	| { type: "moment"; key: string; moment: Moment };

/** The moments with a day heading wherever the day changes (the first moment always has one). */
export function rowsOf(
	moments: readonly Moment[],
	now: number,
	zone: number,
): Row[] {
	const rows: Row[] = [];
	let day: number | null = null;
	for (const moment of moments) {
		const d = dayIndex(moment.at, zone);
		if (d !== day) {
			day = d;
			rows.push({
				type: "day",
				key: `day-${d}`,
				label: dayLabel(moment.at, now, zone),
			});
		}
		rows.push({ type: "moment", key: `m-${moment.seq}`, moment });
	}
	return rows;
}

/** The newest page and the older pages loaded since: one story, oldest first, no moment twice. */
export function mergeMoments(
	...lists: readonly (readonly Moment[])[]
): Moment[] {
	const bySeq = new Map<number, Moment>();
	for (const list of lists) for (const m of list) bySeq.set(m.seq, m);
	return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

/** The screen head's two lines. The time is the device's own clock and zone. */
export function headWords(
	story: Pick<Since, "anchored" | "cursorAt">,
	now: number,
): { kicker: string; title: string } {
	if (story.anchored && story.cursorAt !== null)
		return {
			kicker: "While you were away",
			title: `Since ${leftWhen(story.cursorAt, now)}`,
		};
	return { kicker: "While you were away", title: "This week" };
}

/** What the page can say of the part of the story it left out. */
export function earlierLine(
	story: Pick<Since, "capped">,
	notShown: number,
): string | null {
	if (notShown > 0)
		return notShown === 1
			? "1 earlier moment is not shown."
			: `${notShown} earlier moments are not shown.`;
	return story.capped ? "There was more before this than I could read." : null;
}
