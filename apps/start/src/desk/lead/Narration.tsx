import type { Span, Tone } from "@mfw/daemon/lead/types";
import { Fragment } from "react";
import { ClaimSpan } from "../ui/Chip";
import { cx } from "../ui/cx";
import { narrationPieces, type Piece } from "./narrationPieces";

/**
 * One piece of the lead's line (see `narrationPieces` for how the server's
 * spans are regrouped). The look comes from the SERVER's `claim` field and
 * from nothing else:
 *
 *  - a claim phrase (host-observed solid, agent-reported dashed, inference a
 *    very quiet dotted "my read"): the paper-look mark, the class in words in
 *    its tip and for assistive tech. It is a Tab stop when it opens something
 *    (seen and told always; a guess only when it points at a node);
 *  - a label (a task or epic title): a name, upright ink, no mark, no Tab stop
 *    (it opens nothing yet);
 *  - text: plain connecting words, punctuation and quote marks.
 *
 * A forged or future class value is plain text, so it can never pick a solid
 * underline. The client never writes the words; `text` is a React text node,
 * so markup in a title is shown as markup.
 */
export function PieceView({ piece }: { piece: Piece }) {
	switch (piece.kind) {
		case "text":
			return <>{piece.text}</>;
		case "label":
			return (
				<span className="dk-narr__label" data-ref={piece.ref}>
					{piece.text}
				</span>
			);
		case "claim":
			return (
				<ClaimSpan claim={piece.claim} focusable={piece.opens}>
					{piece.parts.map((p, i) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: the parts are replaced whole
						<PieceView key={i} piece={p} />
					))}
				</ClaimSpan>
			);
	}
}

/**
 * The big serif line: the greeting (the browser's hour, added here) and the
 * server's spans, each with its own spacing. At most three sentences plus an
 * override, by the server's template.
 */
export function Narration({
	spans,
	tone,
	greeting,
	className,
}: {
	spans: readonly Span[];
	/** The server's tone word, kept as a data attribute only; it never changes what is said. */
	tone?: Tone;
	greeting?: string;
	className?: string;
}) {
	return (
		<p className={cx("dk-narr", className)} data-tone={tone}>
			{greeting ? `${greeting} ` : null}
			{narrationPieces(spans).map((piece, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: the line is replaced whole
				<Fragment key={i}>
					<PieceView piece={piece} />
				</Fragment>
			))}
		</p>
	);
}
