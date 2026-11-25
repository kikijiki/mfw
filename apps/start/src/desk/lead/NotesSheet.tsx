import type { InboxItem } from "@mfw/daemon/inbox";
import { quoteData } from "@mfw/daemon/lead/quote-data";
import { DeskLink } from "../shell/DeskLink";
import { linkTo } from "../shell/scaffold-links";
import { Sheet } from "../ui/Sheet";
import { deskName } from "./deskName";
import type { NoteGroup } from "./pickNote";

/** One line of what a note is about, from its card; a note without a card says what the host called it. */
function lineOf(item: InboxItem): string {
	return item.card?.title ?? "A note for you";
}

/**
 * What the note is about: the first thing someone else wrote on it, as data.
 * It is never drawn bare: the row puts it in a `<q>` the browser frames with
 * its own quotation marks, after `quoteData` took every quote mark out of it,
 * cut it at a code point and marked what it claims. The row's own words are
 * the card's host-written title.
 */
function subjectOf(item: InboxItem): string | null {
	const q = item.card?.quotes[0];
	if (!q) return null;
	const first = q.text.split("\n")[0] ?? "";
	const source = q.by === "lead" ? "lead" : q.by;
	return quoteData(first, 70, source) || null;
}

/**
 * The Notes sheet: every note, on every desk, one line each. The desk you are
 * on comes first. "Open" brings a note of this desk to the front of the desk
 * and walks you to another desk for one of its own. Held-back notes are
 * listed too, marked as held back, and are answerable once opened.
 */
export function NotesSheet({
	open,
	onOpenChange,
	groups,
	current,
	names,
	navigate,
	onPromote,
	portal,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	groups: readonly NoteGroup[];
	current: string | null;
	names: readonly string[];
	navigate: (to: string) => void;
	onPromote: (id: string) => void;
	portal?: boolean;
}) {
	const total = groups.reduce((n, g) => n + g.all.length, 0);
	return (
		<Sheet
			open={open}
			onOpenChange={onOpenChange}
			{...(portal === false ? { portal: false } : {})}
			kicker="Notes"
			title={
				total === 0
					? "Nothing is waiting"
					: total === 1
						? "One note is waiting"
						: `${total} notes are waiting`
			}
			description="Everything that needs a decision from you, on every desk."
			closeLabel="Close the notes"
		>
			{groups.map((g) => {
				const held = new Set(g.picked.heldBack.map((i) => i.id));
				const reading = new Set(g.picked.reading.map((i) => i.id));
				const name = deskName(g.project, names);
				return (
					<section key={g.project} className="dk-nsheet__group">
						<h3 className="dk-nsheet__desk">
							{g.project === current ? `${name} (this desk)` : name}
						</h3>
						<ul className="dk-nsheet__list">
							{g.all.map((item) => (
								<li key={item.id} className="dk-nsheet__row">
									<span className="dk-nsheet__what">
										<span className="dk-nsheet__from">
											{item.card?.from ?? "From mfw"}
										</span>
										<span className="dk-nsheet__title">{lineOf(item)}</span>
										{subjectOf(item) ? (
											<q
												className="dk-nsheet__about"
												data-by={item.card?.quotes[0]?.by}
											>
												{subjectOf(item)}
											</q>
										) : null}
										{held.has(item.id) ? (
											<span className="dk-nsheet__tag">held back</span>
										) : null}
										{reading.has(item.id) ? (
											<span className="dk-nsheet__tag">to read</span>
										) : null}
									</span>
									{item.project === current ? (
										<button
											type="button"
											className="dk-btn"
											data-variant="link"
											data-size="sm"
											aria-label={`Open: ${lineOf(item)}`}
											onClick={() => onPromote(item.id)}
										>
											Open
										</button>
									) : (
										<DeskLink
											to={linkTo({ kind: "plan" }, item.project)}
											navigate={(to) => {
												onOpenChange(false);
												navigate(to);
											}}
											className="dk-btn"
											data-variant="link"
											data-size="sm"
											aria-label={`Open on ${name}: ${lineOf(item)}`}
										>
											Open
										</DeskLink>
									)}
								</li>
							))}
						</ul>
					</section>
				);
			})}
		</Sheet>
	);
}
