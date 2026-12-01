import { useQuery } from "@tanstack/react-query";
import { type RefusalQuote, RefusalQuotes } from "../../lib/RefusalQuotes";
import { useTRPC } from "../../lib/trpc";
import { DESK_LIST_CHARS, deskFullName, deskLabel } from "./deskLabel";

export interface Notice {
	id: string;
	kind: "unopened" | "left-out";
	project: string;
	message: string;
	consequence: string;
	quotes: RefusalQuote[];
}

/** How many desks that did not open the top line names before it counts. */
const SHUT_NAMED = 3;

/**
 * The desks that did not open, named above the list: the list scrolls, and the
 * desk on screen's own notices come first in it. Nothing for a single notice,
 * which says it itself.
 */
function ShutDesks({ notices }: { notices: readonly Notice[] }) {
	const shut = notices.filter((n) => n.kind === "unopened");
	if (shut.length === 0 || notices.length < 2) return null;
	const named = shut.slice(0, SHUT_NAMED).map((n) => deskFullName(n.project));
	const more = shut.length - named.length;
	return (
		<p className="dk-notices__shut">
			{shut.length === 1 ? "A desk" : `${shut.length} desks`} did not open:{" "}
			<strong>{named.join(", ")}</strong>
			{more > 0 ? ` and ${more} more` : ""}. Why is below.
		</p>
	);
}

/** How often the list is read again: a link can arrive with any pull. */
const REFRESH_MS = 20_000;

/**
 * What mfw is leaving out, across the top of every screen for as long as it is:
 * a desk that did not open, or a path of a repository's that mfw will not use.
 * The sentences are the host's; what the repository chose is only in the quotes.
 */
export function DeskNotices({
	names,
	current,
}: {
	/** The desks' project names, for the short name a desk goes by. */
	names: readonly string[];
	/** The desk on screen: what concerns it comes first, as the strip scrolls. */
	current: string | null;
}) {
	const trpc = useTRPC();
	const notices = useQuery({
		...trpc.system.notices.queryOptions(),
		refetchInterval: REFRESH_MS,
		staleTime: REFRESH_MS,
	});
	const listed = [...(notices.data ?? [])].sort(
		(a, b) => Number(b.project === current) - Number(a.project === current),
	);
	if (listed.length === 0) return null;
	return (
		<section className="dk-notices" aria-label="What mfw is leaving out">
			<ShutDesks notices={listed} />
			<ul>
				{listed.map((notice) => (
					<li key={notice.id} className="dk-notice" data-kind={notice.kind}>
						<p>
							<strong>
								{notice.kind === "unopened"
									? deskFullName(notice.project)
									: deskLabel(notice.project, names, DESK_LIST_CHARS)}
							</strong>
							{": "}
							{notice.message} {notice.consequence}
						</p>
						<RefusalQuotes quotes={notice.quotes} />
					</li>
				))}
			</ul>
		</section>
	);
}
