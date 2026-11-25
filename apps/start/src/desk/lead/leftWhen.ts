const pad = (n: number) => String(n).padStart(2, "0");
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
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

const dayStart = (d: Date) =>
	new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();

/**
 * When the owner last looked, in the words of the marker line: "today 09:12",
 * "yesterday 18:40", "Tue 18:40" inside the week, "3 Nov 18:40" beyond it. The
 * device's clock and zone: the owner's, not the server's.
 */
export function leftWhen(at: number, now: number): string {
	const t = new Date(at);
	const clock = `${pad(t.getHours())}:${pad(t.getMinutes())}`;
	const days = Math.round((dayStart(new Date(now)) - dayStart(t)) / 86_400_000);
	if (days <= 0) return `today ${clock}`;
	if (days === 1) return `yesterday ${clock}`;
	if (days < 7) return `${DAYS[t.getDay()]} ${clock}`;
	return `${t.getDate()} ${MONTHS[t.getMonth()]} ${clock}`;
}
