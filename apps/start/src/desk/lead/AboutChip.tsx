import { Chip } from "../ui/Chip";
import { aboutWords } from "./aboutLabel";

/**
 * "about “Retry queue”": what the next question is about, above the input.
 * The words are the host's; the title is quoted data (`aboutWords`). The
 * owner takes it off with one press, or with Escape in the box.
 */
export function AboutChip({
	about,
	title,
	onClear,
}: {
	about: string;
	title: string | null;
	onClear: () => void;
}) {
	const words = aboutWords(about, title);
	if (words === null) return null;
	return (
		// biome-ignore lint/a11y/useSemanticElements: a fieldset would draw a box round a pill
		<div className="dk-aboutchip" role="group" aria-label="This question is">
			<Chip kind="about">{words}</Chip>
			<button
				type="button"
				className="dk-aboutchip__x"
				aria-label="Take that off, ask about nothing in particular"
				onClick={onClear}
			>
				<span aria-hidden="true">×</span>
			</button>
		</div>
	);
}
