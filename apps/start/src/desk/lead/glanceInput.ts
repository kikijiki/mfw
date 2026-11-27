import { tzOf } from "../screens/spend/spendView";

/**
 * The owner's clock, asked once and kept for ten minutes so a query key built
 * from it is steady. `lead.glance` and `lead.spend` both take it, so "today"
 * is the same day on the plan's meter, in the glance and on the spending
 * screen: the owner's, not the server's.
 */
const KEEP_MS = 600_000;
let kept: { at: number; tz: ReturnType<typeof tzOf> } | null = null;

export function ownerTz(now: number = Date.now()): ReturnType<typeof tzOf> {
	if (kept && now - kept.at < KEEP_MS && now >= kept.at) return kept.tz;
	kept = { at: now, tz: tzOf(now, 1) };
	return kept.tz;
}

/** The `lead.glance` input for a desk. One place, so every screen and test asks the same question (and shares one cache entry). */
export function glanceInput(project: string) {
	return { project, ...ownerTz() };
}
