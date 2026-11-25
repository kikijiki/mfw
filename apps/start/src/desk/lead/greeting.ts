/**
 * "Morning." / "Afternoon." / "Evening." / "Night.", from the browser's local
 * hour. Added on the client so the server's tests stay time-zone free
 * (LEAD-PLAN 3.2 rule 4). Pure: the caller passes the hour.
 */
export function greeting(hour: number): string {
	const h = Number.isFinite(hour) ? Math.floor(hour) : 12;
	if (h >= 5 && h < 12) return "Morning.";
	if (h >= 12 && h < 18) return "Afternoon.";
	if (h >= 18 && h < 23) return "Evening.";
	return "Night.";
}
