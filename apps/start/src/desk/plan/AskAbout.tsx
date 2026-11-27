import { parseAboutRef } from "@mfw/core/node-ref";
import { Button } from "../ui/Button";
import { said } from "./data";
import { usePointing } from "./pointing";

/**
 * "Ask about this": sets the about-chip in the input to a node. The hook every
 * screen uses (the plan's peek and now-row today; the task, run and diff
 * screens as they are built): give it a ref and say what it is called, in
 * words for a person who cannot see which row it is on. It draws nothing where
 * nothing can take an about-chip (the room), and nothing for a ref the lead
 * cannot be asked about, so a screen never shows a dead button.
 *
 * `name` is DATA (a title); it is only ever inside quotation marks, in the
 * button's accessible name.
 */
export function AskAbout({
	about,
	name,
	size = "sm",
	children = "Ask about this",
}: {
	about: string;
	/** What the row is called: raw data, sanitised and quoted here (`said`). */
	name?: string;
	size?: "sm" | "md";
	children?: string;
}) {
	const { ask } = usePointing();
	if (!ask || parseAboutRef(about) === null) return null;
	return (
		<Button
			variant="link"
			size={size}
			className="dk-askabout"
			aria-label={name ? `${children}: ${said(name)}` : children}
			onClick={() => ask(about)}
		>
			{children}
		</Button>
	);
}
