import { usePointing } from "../../plan/pointing";
import { Button } from "../../ui/Button";

/**
 * "Ask about this": the one slot where a screen offers to point the
 * conversation at a thing it shows (LEAD-PLAN P1.7). Any screen can drop it in
 * with the node ref it is about (`task:<id>`).
 *
 * The default is no-op in the honest sense: until the lead's side provides
 * `PointingContext.ask` (the about-chip), nothing is rendered, rather than a
 * button that does nothing. When it does provide one, this becomes the primary
 * button and calls it with the ref. P1.7 wires the provider; this file does not
 * change.
 */
export function AskAboutButton({
	about,
	onAsked,
}: {
	/** What the question is about, as a node ref the server's `chatAsk.about` accepts. */
	about: string;
	/** Called after the chip is set, so a screen can close what it opened. */
	onAsked?: () => void;
}) {
	const { ask } = usePointing();
	if (!ask) return null;
	return (
		<Button
			variant="primary"
			onClick={() => {
				ask(about);
				onAsked?.();
			}}
		>
			Ask about this
		</Button>
	);
}
