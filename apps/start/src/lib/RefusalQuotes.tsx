/**
 * What a path refusal is about. The refusal's message is a fixed sentence of
 * mfw's; the paths and names a repository chose are listed here, each one in
 * quotation marks under mfw's own label. The host has already put every value
 * through its shared sanitizer, so none can close the marks around it.
 */

export interface RefusalQuote {
	label: string;
	text: string;
}

export function RefusalQuotes({
	quotes,
}: {
	quotes: readonly RefusalQuote[] | null | undefined;
}) {
	if (!quotes?.length) return null;
	return (
		<dl
			data-refusal-quotes=""
			className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-0.5"
			style={{
				color: "var(--mfw-fg-muted)",
				fontSize: "var(--mfw-text-xs)",
			}}
		>
			{quotes.map((quote) => (
				<div key={quote.label} className="contents">
					<dt>{quote.label}</dt>
					<dd
						data-quote=""
						className="mfw-num m-0 min-w-0 [overflow-wrap:anywhere]"
					>
						“{quote.text}”
					</dd>
				</div>
			))}
		</dl>
	);
}
