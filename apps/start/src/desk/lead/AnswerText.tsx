import type { ReactNode } from "react";
import { usePointing } from "../plan/pointing";
import { ClaimSpan } from "../ui/Chip";
import { type AnswerPart, answerParts, type ChatAnswerView } from "./chatRows";

/**
 * The lead's answer: its words, with the phrases the host linked to a node.
 *
 *  - the CLASS of the whole answer comes from its source and nothing else: a
 *    brain answer is one "my read" mark (never the solid "seen" mark), a records
 *    answer is plain. A phrase link adds a way to the node, not a claim;
 *  - a phrase is a button that shows the node on the screen, and lights up with
 *    the node on the plan (and the node with it) while either is pointed at or
 *    focused. With nothing to point at (no desk, no plan) it is plain words;
 *  - every run of words went through the shared sanitizer, and is a React text
 *    node: nothing in an answer is markup;
 *  - a title or other words someone else wrote that the answer repeats is a
 *    framed quotation (`<q>`), and no run holds a quote mark that could pose
 *    as its end.
 */
/** A datum: someone else's words, in a frame whose quote marks are the browser's own. */
const words = (part: AnswerPart): ReactNode =>
	part.data ? <q className="dk-said">{part.text}</q> : part.text;

function Phrase({ part }: { part: AnswerPart & { ref: string } }) {
	const { ask, hovered, hover, open } = usePointing();
	if (ask === undefined)
		return <span className="dk-phrase">{words(part)}</span>;
	const ref = part.ref;
	return (
		// A `<button>` is laid out as one box: a long framed title in one leaves the lines around it broken. This wraps with the sentence and does what a button does.
		// biome-ignore lint/a11y/useSemanticElements: a button cannot wrap inside a line of text; role, focus and both keys are given
		<span
			role="button"
			tabIndex={0}
			className="dk-phrase"
			data-ref={ref}
			data-hot={hovered === ref ? "" : undefined}
			onClick={() => open(ref)}
			onKeyDown={(e) => {
				if (e.key !== "Enter" && e.key !== " ") return;
				e.preventDefault();
				if (!e.repeat) open(ref);
			}}
			onMouseEnter={() => hover(ref)}
			onMouseLeave={() => hover(null)}
			onFocus={() => hover(ref)}
			onBlur={() => hover(null)}
		>
			{words(part)}
			<span className="dk-sr"> (shows it on the screen)</span>
		</span>
	);
}

export function AnswerText({ answer }: { answer: ChatAnswerView }) {
	const parts = answerParts(answer);
	const inner: ReactNode[] = parts.map((p, i) =>
		p.ref ? (
			// biome-ignore lint/suspicious/noArrayIndexKey: the answer is replaced whole
			<Phrase key={i} part={{ ...p, ref: p.ref }} />
		) : (
			// biome-ignore lint/suspicious/noArrayIndexKey: the answer is replaced whole
			<span key={i}>{words(p)}</span>
		),
	);
	return (
		<p className="dk-narr dk-reply">
			{answer.source === "brain" && inner.length > 0 ? (
				<ClaimSpan claim="inference">{inner}</ClaimSpan>
			) : (
				inner
			)}
		</p>
	);
}
