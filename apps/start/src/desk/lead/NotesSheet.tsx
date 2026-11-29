import type { InboxItem } from "@mfw/daemon/inbox";
import { isSetAside } from "@mfw/daemon/lead/note-order";
import { quoteData, quoteName } from "@mfw/daemon/lead/quote-data";
import { withoutLine } from "@mfw/daemon/outward";
import { DeskLink } from "../shell/DeskLink";
import { DESK_LIST_CHARS, deskLabel } from "../shell/deskLabel";
import { linkTo } from "../shell/scaffold-links";
import { Sheet } from "../ui/Sheet";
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
	const line = q.text.split("\n")[0] ?? "";
	const first = item.kind === "brain_notice" ? withoutLine(line) : line;
	const source = q.by === "record" ? "repo" : q.by;
	return quoteData(first, 70, source) || null;
}

/** How a set-aside note comes back, said above the ones that were. */
const BRING_BACK =
	"Nothing was approved or declined. Bring one back to count it with your other notes again, where you can answer it.";

/**
 * The Notes sheet: every note, on every desk, one line each. The desk you are
 * on comes first. "Open" brings a note of this desk to the front of the desk
 * and walks you to another desk for one of its own. Held-back notes are
 * listed too, marked as held back, and are answerable once opened. The count in
 * the heading is of what waits: notes the owner set aside are in a section of
 * their own, after the rest, and are counted nowhere until one is brought
 * back, which the daemon records: it then waits like any other note.
 */
export function NotesSheet({
	open,
	onOpenChange,
	groups,
	current,
	names,
	navigate,
	onPromote,
	onBringBack,
	failure,
	canBringBack,
	portal,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	groups: readonly NoteGroup[];
	current: string | null;
	names: readonly string[];
	navigate: (to: string) => void;
	onPromote: (id: string) => void;
	onBringBack: (item: InboxItem) => void;
	/** Why the last "Bring back" did not happen, in the host's words. */
	failure?: string | null;
	/** False while the daemon is not being heard. */
	canBringBack: boolean;
	portal?: boolean;
}) {
	const total = groups.reduce((n, g) => n + g.all.length, 0);
	const aside = groups.flatMap((g) => g.picked.aside);

	const row = (item: InboxItem, tags: readonly string[], desk?: string) => (
		<li key={item.id} className="dk-nsheet__row">
			<span className="dk-nsheet__what">
				<span className="dk-nsheet__from">
					{item.card?.from ?? "From mfw"}
					{desk ? ` · ${desk}` : ""}
				</span>
				<span className="dk-nsheet__title">{lineOf(item)}</span>
				{subjectOf(item) ? (
					<q className="dk-nsheet__about" data-by={item.card?.quotes[0]?.by}>
						{subjectOf(item)}
					</q>
				) : null}
				{tags.map((tag) => (
					<span key={tag} className="dk-nsheet__tag">
						{tag}
					</span>
				))}
			</span>
			{isSetAside(item) ? (
				<button
					type="button"
					className="dk-btn"
					data-variant="link"
					data-size="sm"
					aria-label={`Bring back: ${lineOf(item)}`}
					disabled={!canBringBack}
					onClick={() => onBringBack(item)}
				>
					Bring back
				</button>
			) : item.project === current ? (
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
					aria-label={`Open on “${quoteName(deskLabel(item.project, names, DESK_LIST_CHARS), DESK_LIST_CHARS)}”: ${lineOf(item)}`}
				>
					Open
				</DeskLink>
			)}
		</li>
	);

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
			description={
				total === 0
					? "Nothing needs a decision from you right now."
					: "Everything that needs a decision from you, on every desk."
			}
			closeLabel="Close the notes"
		>
			{groups
				.filter((g) => g.all.length > 0)
				.map((g) => {
					const held = new Set(g.picked.heldBack.map((i) => i.id));
					const reading = new Set(g.picked.reading.map((i) => i.id));
					const name = deskLabel(g.project, names, DESK_LIST_CHARS);
					return (
						<section key={g.project} className="dk-nsheet__group">
							<h3 className="dk-nsheet__desk">
								{g.project === current ? `${name} (this desk)` : name}
							</h3>
							<ul className="dk-nsheet__list">
								{g.all.map((item) =>
									row(item, [
										...(held.has(item.id) ? ["held back"] : []),
										...(reading.has(item.id) ? ["to read"] : []),
									]),
								)}
							</ul>
						</section>
					);
				})}
			{aside.length > 0 ? (
				<section className="dk-nsheet__group">
					<h3 className="dk-nsheet__desk">Set aside</h3>
					<p className="dk-nsheet__how">{BRING_BACK}</p>
					{failure ? (
						<p className="dk-note__error" role="alert">
							{failure}
						</p>
					) : null}
					<ul className="dk-nsheet__list">
						{aside.map((item) =>
							row(
								item,
								["set aside"],
								deskLabel(item.project, names, DESK_LIST_CHARS),
							),
						)}
					</ul>
				</section>
			) : null}
		</Sheet>
	);
}
