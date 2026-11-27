/**
 * A card's title as a screen's heading. It is someone's words, drawn as the
 * prototype draws a heading but marked as data: the kicker above it says "card
 * title", the heading carries the dashed rule of an agent's quotation
 * (`[data-data="card-title"]` in primitives.css), and the heading's accessible
 * name puts it inside quotation marks ("Card title “Retry queue”"). The
 * visible text has no literal marks, which read oddly at heading size.
 *
 * `title` must already be sanitised data (`dataTitle` / `headTitle`): it holds
 * no quotation mark of its own.
 */
export function CardTitle({ title }: { title: string }) {
	return (
		<>
			<span className="dk-sr">{"Card title “"}</span>
			<span className="dk-cardtitle">{title}</span>
			<span className="dk-sr">{"”"}</span>
		</>
	);
}
