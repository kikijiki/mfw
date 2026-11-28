import { sanitizeLabel } from "@mfw/daemon/lead/quote-data";

/**
 * A task's title in the review header. It is data: nothing invisible or
 * directional survives, and it is isolated so its own letters cannot reorder
 * what stands beside it. Unsanitised, a right-to-left override shows
 * `gnp.exe` as `exe.png` on the screen where the work is approved.
 */
export function ReviewTitle({ title }: { title: string }) {
	return <bdi data-testid="review-title">{sanitizeLabel(title)}</bdi>;
}
