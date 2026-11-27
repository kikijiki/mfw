import { quoteData } from "@mfw/daemon/lead/quote-data";
import type { Moment, Since, Span } from "@mfw/daemon/lead/types";
import { useQuery } from "@tanstack/react-query";
import { Fragment, useContext, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useSeenCursor } from "../../lib/seen";
import { useTRPC, useTRPCClient } from "../../lib/trpc";
import { deskError } from "../lead/deskError";
import { PieceView } from "../lead/Narration";
import { narrationPieces } from "../lead/narrationPieces";
import { DeskLink } from "../shell/DeskLink";
import { ScreenHeadSlot } from "../shell/ScreenHead";
import { linkTo } from "../shell/scaffold-links";
import { Button } from "../ui/Button";
import { Empty, ErrorLine, Loading } from "../ui/States";
import {
	clock,
	deviceZone,
	earlierLine,
	headWords,
	mergeMoments,
	rowsOf,
} from "./sinceView";

/** What stands in for a title with nothing visible left in it. Host-written. */
const UNTITLED = "(untitled)";
/** A label is cut here, as the server cuts it (`narration.ts`). */
const LABEL_MAX = 80;

/**
 * A moment's spans, ready to draw. The sentence and every class are the
 * server's (`lead/since.ts`). A label (a task's title) is data: it goes
 * through the shared sanitizer once more at the print site, so even a story
 * from another source cannot carry a quote mark, a bidi or control character,
 * or an unmarked strong word into the lead's sentence. It is drawn as a React
 * text node between the template's own quotation marks.
 */
export function momentSpans(spans: readonly Span[]): Span[] {
	return spans.map((s) =>
		s.ref !== undefined && s.claim === null
			? { ...s, text: quoteData(s.text, LABEL_MAX, "agent") || UNTITLED }
			: s,
	);
}

function MomentLine({ spans }: { spans: readonly Span[] }) {
	return (
		<>
			{narrationPieces(momentSpans(spans)).map((piece, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: the line is replaced whole
				<Fragment key={i}>
					<PieceView piece={piece} />
				</Fragment>
			))}
		</>
	);
}

/**
 * The marker where the story begins: a thin warm rule, "you left here". It is
 * said only when the whole story is on screen: with older moments left out,
 * the marker would sit in the wrong place.
 */
function LeftHere() {
	return (
		<li className="dk-since__left">
			<span>you left here</span>
		</li>
	);
}

/** The head, in the screen's own head slot under the tabs (inline on its own). */
function Head({ story, now }: { story: Since | undefined; now: number }) {
	const slot = useContext(ScreenHeadSlot);
	const words = story
		? headWords(story, now)
		: { kicker: "While you were away", title: "Since you left" };
	const head = (
		<div className="dk-since__head" data-in-head={slot ? "" : undefined}>
			<p className="dk-since__kicker">{words.kicker}</p>
			{slot ? (
				<h1 className="dk-since__title">{words.title}</h1>
			) : (
				<h2 className="dk-since__title">{words.title}</h2>
			)}
		</div>
	);
	return slot ? createPortal(head, slot) : head;
}

/**
 * The since screen (LEAD-PLAN 3.9; prototype "While you were away"): the
 * story of what the host recorded after the owner's cursor, oldest first, each
 * moment with its time and its claim mark. "I'm caught up" moves the server's
 * cursor and nothing else does: opening the screen only reads.
 *
 * `zone` is the owner's zone in minutes east of UTC (the device's; a test
 * passes its own).
 */
export function SinceScreen({
	project,
	navigate,
	zone: zoneProp,
	now: nowProp,
}: {
	project: string;
	navigate: (to: string) => void;
	zone?: number;
	/** The clock, for the day headings and the head; the device's when absent. */
	now?: number;
}) {
	const trpc = useTRPC();
	const client = useTRPCClient();
	const zone = zoneProp ?? deviceZone();
	// The clock is read after mount so a server render and the first client render agree.
	const [clockNow, setClockNow] = useState<number | null>(nowProp ?? null);
	useEffect(() => {
		if (nowProp === undefined) setClockNow(Date.now());
	}, [nowProp]);
	const now = clockNow ?? 0;

	const story = useQuery(
		trpc.lead.since.queryOptions({ project, tzOffsetMin: zone }),
	);
	const seen = useSeenCursor(project);
	const data = story.data;

	// Older pages the owner asked for. They belong to the cursor they were read at: a new cursor starts the story again.
	const [older, setOlder] = useState<{
		moments: Moment[];
		next: number | null;
		notShown: number;
		failed: boolean;
		loading: boolean;
	} | null>(null);
	const sinceSeq = data?.sinceSeq;
	// biome-ignore lint/correctness/useExhaustiveDependencies: the cursor or the desk changing is the reset
	useEffect(() => setOlder(null), [project, sinceSeq]);

	const loadEarlier = async () => {
		const before = older?.next ?? data?.nextBefore ?? null;
		if (before === null) return;
		setOlder((o) => ({
			moments: o?.moments ?? [],
			next: o?.next ?? before,
			notShown: o?.notShown ?? data?.notShown ?? 0,
			failed: false,
			loading: true,
		}));
		try {
			const page = await client.lead.since.query({
				project,
				before,
				tzOffsetMin: zone,
			});
			setOlder((o) => ({
				moments: mergeMoments(o?.moments ?? [], page.moments),
				next: page.nextBefore,
				notShown: page.notShown,
				failed: false,
				loading: false,
			}));
		} catch {
			setOlder((o) => ({
				moments: o?.moments ?? [],
				next: o?.next ?? before,
				notShown: o?.notShown ?? data?.notShown ?? 0,
				failed: true,
				loading: false,
			}));
		}
	};

	// "Caught up" is the owner's word, said here and nowhere else. The story stays on screen: it is what they just read.
	const [caught, setCaught] = useState<number | null>(null);
	// biome-ignore lint/correctness/useExhaustiveDependencies: another desk or cursor starts a fresh story
	useEffect(() => setCaught(null), [project, sinceSeq]);
	const [problem, setProblem] = useState<string | null>(null);
	const catchUp = async () => {
		if (!data) return;
		setProblem(null);
		const outcome = await seen.markSeen(data.latestSeq);
		if (outcome.ok) setCaught(data.latestSeq);
		// One plain sentence chosen by the failure's code: nothing the server said is shown.
		else setProblem(deskError(outcome.error));
	};

	const moments = mergeMoments(data?.moments ?? [], older?.moments ?? []);
	const notShown = older ? older.notShown : (data?.notShown ?? 0);
	const rows = rowsOf(moments, now, zone);
	const left = data ? earlierLine(data, notShown) : null;
	/** There is something to mark: the server has events past the cursor. */
	const behind =
		data !== undefined && (seen.seq ?? data.sinceSeq) < data.latestSeq;

	return (
		<section className="dk-since" aria-label="Since you left">
			<Head story={data} now={now} />

			{story.isPending ? (
				<Loading label="Looking back at what happened" />
			) : story.isError && !data ? (
				<ErrorLine
					action={
						<Button
							variant="link"
							size="sm"
							onClick={() => void story.refetch()}
						>
							Try again
						</Button>
					}
				>
					I can&rsquo;t look back right now.{" "}
				</ErrorLine>
			) : data && moments.length === 0 ? (
				<Empty>
					<p>
						<MomentLine spans={data.summary.spans} />
					</p>
				</Empty>
			) : data ? (
				<>
					<p className="dk-since__lede">
						<MomentLine spans={data.summary.spans} />
					</p>
					<ol
						className="dk-since__moments"
						aria-label="What happened, oldest first"
					>
						{left !== null ? (
							<li className="dk-since__earlier" data-earlier="">
								<span>{left}</span>
								{notShown > 0 ? (
									<Button
										variant="link"
										size="sm"
										pending={older?.loading === true}
										onClick={() => void loadEarlier()}
									>
										Show earlier
									</Button>
								) : null}
								{older?.failed ? (
									<span className="dk-since__retry" role="alert">
										I couldn&rsquo;t read those. Try again in a moment.
									</span>
								) : null}
							</li>
						) : data.anchored ? (
							<LeftHere />
						) : null}
						{rows.map((row) =>
							row.type === "day" ? (
								<li key={row.key} className="dk-since__day" role="presentation">
									{row.label}
								</li>
							) : (
								<li
									key={row.key}
									className="dk-since__moment"
									data-kind={row.moment.kind}
									data-hour={row.moment.hour}
								>
									<time dateTime={new Date(row.moment.at).toISOString()}>
										{clock(row.moment.at, zone)}
									</time>
									<span className="dk-since__tick" aria-hidden="true" />
									<p className="dk-since__line">
										<MomentLine spans={row.moment.spans} />
									</p>
								</li>
							),
						)}
					</ol>
					<div className="dk-since__actions">
						<Button
							variant="primary"
							pending={seen.pending}
							disabled={caught !== null || !behind}
							onClick={() => void catchUp()}
						>
							{caught !== null ? "Caught up" : "I’m caught up"}
						</Button>
						<DeskLink
							to={linkTo({ kind: "timeline", search: {} }, project)}
							navigate={navigate}
							className="dk-btn"
							data-variant="default"
							data-size="md"
						>
							See it on the timeline
						</DeskLink>
						<span className="dk-since__status" role="status">
							{caught !== null ? "Done. I’ll start from here next time." : ""}
							{problem ?? ""}
						</span>
					</div>
				</>
			) : null}
		</section>
	);
}
