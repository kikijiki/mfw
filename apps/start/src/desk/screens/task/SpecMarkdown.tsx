import type { ComponentPropsWithoutRef, ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

/**
 * A card's body or spec, drawn as markdown: the safe path, and nothing else.
 *
 *  - react-markdown with `remark-gfm` only. No rehype plugin, no raw HTML
 *    (`skipHtml`; `securityReview.test.ts` bans the raw-HTML plugin and its
 *    dangerous-HTML option everywhere), so a `<script>` or `<img onerror>` in the
 *    text is dropped, never parsed into elements.
 *  - Every link is neutralised: a link is drawn as its words in a span, with no
 *    `href`, so nothing in a card can send the owner anywhere. An image is drawn
 *    as its alt text. `urlTransform` empties every URL on top of that.
 *  - No headings from the card's text: a `#` heading would break the screen's
 *    own outline, so every heading level is drawn as a bold line.
 *  - No mermaid, no highlighter, no eval: it is the renderer's own pure code.
 *
 * The caller wraps it in a quote frame; the server has already removed
 * invisible, bidi and control characters and cut it to a length (`lead.taskBody`).
 * It is loaded only when the owner opens the spec.
 */

const line = (children: ReactNode) => <p className="dk-spec__h">{children}</p>;

const components = {
	a: ({ children }: ComponentPropsWithoutRef<"a">) => (
		<span className="dk-spec__link">{children}</span>
	),
	img: ({ alt }: ComponentPropsWithoutRef<"img">) => (
		<span className="dk-spec__link">{alt ? `[image: ${alt}]` : "[image]"}</span>
	),
	h1: ({ children }: ComponentPropsWithoutRef<"h1">) => line(children),
	h2: ({ children }: ComponentPropsWithoutRef<"h2">) => line(children),
	h3: ({ children }: ComponentPropsWithoutRef<"h3">) => line(children),
	h4: ({ children }: ComponentPropsWithoutRef<"h4">) => line(children),
	h5: ({ children }: ComponentPropsWithoutRef<"h5">) => line(children),
	h6: ({ children }: ComponentPropsWithoutRef<"h6">) => line(children),
	// A task list's checkbox is a picture of the card's own checklist, never something to press.
	input: () => <span className="dk-spec__box" aria-hidden="true" />,
};

export default function SpecMarkdown({ text }: { text: string }) {
	return (
		<div className="dk-spec__md">
			<ReactMarkdown
				remarkPlugins={[remarkGfm]}
				skipHtml
				urlTransform={() => ""}
				components={components}
			>
				{text}
			</ReactMarkdown>
		</div>
	);
}
