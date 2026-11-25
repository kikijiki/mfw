/** The statuses `brain.directions` reports. */
export type DirectionState =
	| "drafting"
	| "drafted"
	| "held"
	| "done"
	| "no_draft";

export type BadgeTone = "neutral" | "accent" | "ok" | "warn";

/** How a direction's status reads in the thread. */
export function directionBadge(
	status: DirectionState,
	received: boolean,
): { label: string; tone: BadgeTone } {
	switch (status) {
		case "drafting":
			return received
				? { label: "drafting", tone: "accent" }
				: { label: "waiting for the lead", tone: "neutral" };
		case "drafted":
			return { label: "drafted", tone: "accent" };
		case "held":
			return { label: "held for you", tone: "warn" };
		case "done":
			return { label: "done", tone: "ok" };
		case "no_draft":
			return { label: "no draft", tone: "neutral" };
	}
}

/** Poll only while something can still change on its own. */
export function directionsOpen(
	list: readonly { status: DirectionState }[] | undefined,
): boolean {
	return (list ?? []).some(
		(d) => d.status !== "done" && d.status !== "no_draft",
	);
}
