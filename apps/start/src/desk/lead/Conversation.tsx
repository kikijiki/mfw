import { quoteData, sanitizeBlock } from "@mfw/daemon/lead/quote-data";
import {
	type Ref,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { useLive } from "../../lib/live";
import { useForgetOnceStarted } from "../../lib/starting";
import { Face } from "../motion";
import { DeskLink } from "../shell/DeskLink";
import { useStartingUp } from "../shell/StartingScreen";
import { linkTo } from "../shell/scaffold-links";
import { Button } from "../ui/Button";
import { Chip } from "../ui/Chip";
import { atBottom } from "../ui/follow";
import { Receipt } from "../ui/Note";
import { Tip } from "../ui/Tip";
import { VirtualList, type VirtualListHandle } from "../ui/VirtualList";
import { AnswerText } from "./AnswerText";
import {
	aboutWords,
	NO_TITLES,
	type TitleSource,
	titleOfRef,
} from "./aboutLabel";
import { type AnswerBadge, answerBadges } from "./answerBadges";
import {
	CHAT_CHARS,
	type ChatAnswerView,
	type ChatRow,
	chatRows,
	intentLabel,
	lastItems,
	PAGE,
	type ThreadItem,
	threadItems,
	VIRTUAL_AT,
} from "./chatRows";
import { citationLink } from "./citationLink";
import { talkError } from "./deskError";
import { type DirectionState, directionBadge } from "./directions";
import { useReceipts } from "./receiptStore";
import { useTurns } from "./turnStore";
import {
	foldOffer,
	useChatThread,
	useDirections,
	useFoldedOffers,
	useGiveOffer,
	useRefreshChat,
} from "./useChat";
import { useTitles } from "./useTitles";

/**
 * The thread under the lead's line: the owner's own words, the lead's answers,
 * and, in time order beside them, what the owner's answers to notes did
 * (receipts) and how a taken-on request is going (direction asides). One place
 * for everything the owner did, so nothing happens out of sight.
 *
 * Trust rules, all in this file:
 *  - every string that someone else wrote (the owner's words quoted back, an
 *    answer, a citation id, a direction's text, a receipt) goes through the
 *    shared sanitizer (`quote-data`) and is a React text node: markup is only
 *    characters, and no quote mark can close a quotation around it;
 *  - the owner's own words, when the lead shows them back as the offer, sit
 *    in a quote frame that says whose words they are;
 *  - an answer is the lead's words, never a record: a brain answer is one
 *    `inference` span ("my read"), a records answer is plain, and nothing here
 *    can pick the solid "seen" underline;
 *  - a status or a refusal is a host-written sentence (`deskError`), never the
 *    server's message.
 */

function Badge({ badge }: { badge: AnswerBadge }) {
	return (
		<Tip label={badge.tip}>
			<span className="dk-chip" data-kind="default" data-tone={badge.tone}>
				<span className="dk-chip__text">{badge.label}</span>
				<span className="dk-sr"> ({badge.tip})</span>
			</span>
		</Tip>
	);
}

function Thinking({ offline }: { offline: boolean }) {
	return (
		<div className="dk-thinking" role="status">
			<Face state={offline ? "offline" : "thinking"} size={30} />
			{offline ? (
				<span>I&rsquo;ll answer when we&rsquo;re back online.</span>
			) : (
				<>
					<span className="dk-dots" aria-hidden="true">
						<i />
						<i />
						<i />
					</span>
					<span className="dk-sr">The lead is thinking.</span>
				</>
			)}
		</div>
	);
}

interface OfferProps {
	answer: ChatAnswerView;
	folded: boolean;
	disabledWhy: string | null;
	pending: boolean;
	problem: string | null;
	onGive: () => void;
	onFold: (fold: boolean) => void;
}

/** The owner's own words, offered back: nothing happens until "Take it on". Typing "yes" is a new question. */
function Offer({
	answer,
	folded,
	disabledWhy,
	pending,
	problem,
	onGive,
	onFold,
}: OfferProps) {
	if (!answer.offer) return null;
	if (folded) {
		return (
			<p className="dk-offer dk-offer--folded">
				<Button variant="link" size="sm" onClick={() => onFold(false)}>
					Take that on after all?
				</Button>
			</p>
		);
	}
	return (
		<div className="dk-offer">
			<figure className="dk-quote" data-by="owner">
				<figcaption>
					Your words <span>(you wrote this)</span>
				</figcaption>
				<blockquote>{sanitizeBlock(answer.offer, CHAT_CHARS)}</blockquote>
			</figure>
			<div className="dk-offer__actions">
				<Button
					variant="primary"
					pending={pending}
					disabled={disabledWhy !== null}
					onClick={onGive}
				>
					Take it on
				</Button>
				<Button variant="link" onClick={() => onFold(true)}>
					Not now
				</Button>
			</div>
			{disabledWhy ? <p className="dk-offer__why">{disabledWhy}</p> : null}
			{problem ? (
				<p className="dk-offer__why" role="alert">
					{problem}
				</p>
			) : null}
		</div>
	);
}

export interface ConversationViewProps {
	project: string;
	items: readonly ThreadItem[];
	/** How many items are before the first one drawn. */
	earlier: number;
	onEarlier: () => void;
	offline: boolean;
	/** Why "Take it on" is disabled right now, in the lead's words; null when it is not. */
	cannotGive: string | null;
	givingId: string | null;
	problem: { answerId: string; text: string } | null;
	folded: ReadonlySet<string>;
	onGive: (answerId: string) => void;
	onFold: (answerId: string, fold: boolean) => void;
	onSeeNote: () => void;
	navigate: (to: string) => void;
	/** The phone only: the screen is behind the conversation, so a turn's line offers to open it. */
	onOpenTurn?: ((to: string) => void) | undefined;
	/** "Put it back"; without it, a plain navigation. */
	onPutBack?: ((back: string) => void) | undefined;
	/** Titles the page already has, to name what a question was about; none means the kind is named. */
	titles?: TitleSource;
	/** Draw through the shared virtual list (a long thread). */
	virtual?: boolean;
	/** The long thread's list: its own scroll area, which follows only while the owner is at its end. */
	listRef?: Ref<VirtualListHandle>;
	onListEnd?: (atEnd: boolean) => void;
	/** New lines came while the owner was reading upward: say so, and offer the way back. */
	showJump?: boolean;
	onJump?: () => void;
}

function Turn({ row, props }: { row: ChatRow; props: ConversationViewProps }) {
	const { answer } = row;
	const label = answer ? intentLabel(answer.intent) : null;
	// "about “Retry queue”": the host's words around a quoted title read from the cache.
	const about = row.about
		? aboutWords(row.about, titleOfRef(row.about, props.titles ?? NO_TITLES))
		: null;
	const said = [label, about].filter((x): x is string => x !== null);
	return (
		<>
			<div className="dk-you">
				<p className="dk-you__text">
					{sanitizeBlock(row.question, CHAT_CHARS)}
				</p>
				{said.length > 0 ? (
					<p className="dk-you__label">{said.join(" · ")}</p>
				) : null}
			</div>
			{answer ? (
				<div className="dk-say" data-source={answer.source}>
					<AnswerText answer={answer} />
					<div className="dk-say__meta">
						{answerBadges(answer).map((b) => (
							<Badge key={b.label} badge={b} />
						))}
						{answer.citations.map((c) => {
							const link = citationLink(c);
							return link.screen ? (
								<DeskLink
									key={`${c.kind}:${c.id}`}
									className="dk-cite"
									to={linkTo(link.screen, props.project)}
									navigate={props.navigate}
								>
									{link.label}
								</DeskLink>
							) : (
								<span key={`${c.kind}:${c.id}`} className="dk-cite">
									{link.label}
								</span>
							);
						})}
					</div>
					{row.directionGiven ? null : (
						<Offer
							answer={answer}
							folded={props.folded.has(answer.id)}
							disabledWhy={props.cannotGive}
							pending={props.givingId === answer.id}
							problem={
								props.problem?.answerId === answer.id
									? props.problem.text
									: null
							}
							onGive={() => props.onGive(answer.id)}
							onFold={(fold) => props.onFold(answer.id, fold)}
						/>
					)}
				</div>
			) : (
				<Thinking offline={props.offline} />
			)}
		</>
	);
}

function ItemView({
	item,
	props,
}: {
	item: ThreadItem;
	props: ConversationViewProps;
}) {
	switch (item.kind) {
		case "turn":
			return <Turn row={item.row} props={props} />;
		case "aside": {
			const d = item.direction;
			const badge = directionBadge(d.status as DirectionState, d.received);
			const hidden = d.taskIds.length - 3;
			return (
				<div className="dk-aside" data-status={d.status}>
					<Chip data-tone={badge.tone}>{badge.label}</Chip>{" "}
					<q className="dk-aside__q">{quoteData(d.text, 90, "host")}</q>
					{d.status === "held" ? (
						<>
							{" "}
							<Button variant="link" size="sm" onClick={props.onSeeNote}>
								See the note
							</Button>
						</>
					) : null}
					{d.taskIds.slice(0, 3).map((id) => (
						<span key={id}>
							{" "}
							<DeskLink
								className="dk-cite"
								to={linkTo({ kind: "task", id }, props.project)}
								navigate={props.navigate}
							>
								{quoteData(id, 24, "host")}
							</DeskLink>
						</span>
					))}
					{hidden > 0 ? ` +${hidden}` : null}
				</div>
			);
		}
		case "turned":
			return (
				<div className="dk-aside dk-aside--turn" data-turned="">
					<span>{item.turn.text}</span>{" "}
					{props.onOpenTurn ? (
						<>
							<Button
								variant="link"
								size="sm"
								onClick={() => props.onOpenTurn?.(item.turn.to)}
							>
								Open it
							</Button>{" "}
						</>
					) : null}
					<Button
						variant="link"
						size="sm"
						onClick={() => (props.onPutBack ?? props.navigate)(item.turn.back)}
					>
						Put it back
					</Button>
				</div>
			);
		case "receipt":
			return (
				<div className="dk-aside" data-tone={item.receipt.tone}>
					<Receipt>{sanitizeBlock(item.receipt.text, 240)}</Receipt>
				</div>
			);
	}
}

/** The thread, drawn from what it is given. Pure: the container below supplies it. */
export function ConversationView(props: ConversationViewProps) {
	const { items, earlier } = props;
	const list = (
		<>
			{earlier > 0 ? (
				<li className="dk-earlier">
					<Button variant="link" size="sm" onClick={props.onEarlier}>
						{earlier === 1 ? "1 earlier line" : `${earlier} earlier lines`}
					</Button>
				</li>
			) : null}
		</>
	);
	const jump = props.showJump ? (
		<button type="button" className="dk-jump" onClick={props.onJump}>
			Jump to latest
		</button>
	) : null;
	if (props.virtual) {
		return (
			<div className="dk-convo dk-convo--virtual" data-count={items.length}>
				{list}
				<VirtualList
					className="dk-convo__list"
					items={items}
					itemKey={(item) => item.key}
					estimateHeight={96}
					pinned
					{...(props.listRef ? { ref: props.listRef } : {})}
					{...(props.onListEnd ? { onPinnedChange: props.onListEnd } : {})}
					renderItem={(item) => (
						<div className="dk-item" data-kind={item.kind} data-item={item.key}>
							<ItemView item={item} props={props} />
						</div>
					)}
				/>
				{jump}
			</div>
		);
	}
	return (
		<>
			<ol
				className="dk-convo"
				aria-label="What we said"
				data-count={items.length}
			>
				{list}
				{items.map((item) => (
					<li
						key={item.key}
						className="dk-item"
						data-kind={item.kind}
						data-item={item.key}
					>
						<ItemView item={item} props={props} />
					</li>
				))}
			</ol>
			{jump}
		</>
	);
}

/** The id the lead's side gives the one note, so "See the note" can bring it into view. */
export const NOTE_ID = "dk-lead-note";

/**
 * The container: reads the thread, the directions and the receipts, pages the
 * thread by whole items, and follows the newest line only while the owner is
 * already at the bottom of the lead's side (`scroller`).
 */
export function Conversation({
	project,
	navigate,
	scroller,
	cannotGive,
	onOpenTurn,
	onPutBack,
}: {
	project: string;
	navigate: (to: string) => void;
	onOpenTurn?: ConversationViewProps["onOpenTurn"];
	onPutBack?: ConversationViewProps["onPutBack"];
	/** The lead side's scrolling element, for "stay at the bottom unless the owner scrolled up". */
	scroller?: React.RefObject<HTMLElement | null>;
	/** Why the offer cannot be taken right now, if so (the desk is offline, or has no lead). */
	cannotGive: string | null;
}) {
	const live = useLive();
	const startingUp = useStartingUp();
	const thread = useChatThread(project);
	const directions = useDirections(project);
	const receipts = useReceipts(project);
	const turns = useTurns(project);
	const titles = useTitles(project);
	const folded = useFoldedOffers(project);
	const give = useGiveOffer(project);
	const [shown, setShown] = useState(PAGE);
	const [problem, setProblem] = useState<{
		answerId: string;
		text: string;
	} | null>(null);
	useForgetOnceStarted(problem?.text, () => setProblem(null));

	const rows = useMemo(() => chatRows(thread.data?.entries), [thread.data]);
	const all = useMemo(
		() => threadItems(rows, directions.data, receipts, turns),
		[rows, directions.data, receipts, turns],
	);
	const { visible, earlier } = lastItems(all, shown);

	const virtual = visible.length > VIRTUAL_AT;

	// The view moves by itself only while the owner is at the bottom (the lead side's scroll, and, for a long thread, the list's own).
	const [outerEnd, setOuterEnd] = useState(true);
	const [listEnd, setListEnd] = useState(true);
	const atEnd = outerEnd && (!virtual || listEnd);
	const atEndRef = useRef(true);
	atEndRef.current = atEnd;
	const listRef = useRef<VirtualListHandle | null>(null);
	const outerAtBottom = useRef(true);
	useEffect(() => {
		const el = scroller?.current;
		if (!el) return;
		const read = () => {
			outerAtBottom.current = atBottom(el);
			setOuterEnd(outerAtBottom.current);
		};
		read();
		el.addEventListener("scroll", read, { passive: true });
		return () => el.removeEventListener("scroll", read);
	}, [scroller]);

	// Older lines added above: the line being read stays where it is.
	const keep = useRef<number | null>(null);
	const justPrepended = useRef(false);
	// biome-ignore lint/correctness/useExhaustiveDependencies: run after the older lines are drawn
	useLayoutEffect(() => {
		const el = scroller?.current;
		if (el && keep.current !== null) {
			el.scrollTop = el.scrollHeight - keep.current;
			justPrepended.current = true;
		}
		keep.current = null;
	}, [shown, scroller]);

	// What changes the height: a new item, or a thinking line turning into an answer (same count, taller).
	const answered = rows.filter((r) => r.answer).length;
	const lastKey = visible.at(-1)?.key ?? "";
	// biome-ignore lint/correctness/useExhaustiveDependencies: follow when the content grows, not on every render
	useEffect(() => {
		const el = scroller?.current;
		if (justPrepended.current) {
			justPrepended.current = false;
			return;
		}
		if (el && outerAtBottom.current) el.scrollTop = el.scrollHeight;
	}, [visible.length, answered, scroller]);

	// New lines while the owner reads upward are not scrolled to: they are said, with a way back.
	const [unseen, setUnseen] = useState(false);
	// biome-ignore lint/correctness/useExhaustiveDependencies: only a new last line or a new answer counts as news
	useEffect(() => {
		if (!atEndRef.current) setUnseen(true);
	}, [lastKey, answered]);
	useEffect(() => {
		if (atEnd) setUnseen(false);
	}, [atEnd]);
	const jump = () => {
		const el = scroller?.current;
		if (el) el.scrollTop = el.scrollHeight;
		listRef.current?.scrollToBottom();
		setUnseen(false);
	};
	const onEarlier = () => {
		const el = scroller?.current;
		if (el) keep.current = el.scrollHeight - el.scrollTop;
		setShown((n) => n + PAGE);
	};

	// The face and its words come from the glance: read it again once the last open question is answered.
	const pending = thread.data?.pending ?? 0;
	const wasPending = useRef(false);
	const refresh = useRefreshChat(project);
	useEffect(() => {
		if (wasPending.current && pending === 0) refresh();
		wasPending.current = pending > 0;
	}, [pending, refresh]);

	const seeNote = useCallback(() => {
		const el = document.getElementById(NOTE_ID);
		el?.scrollIntoView({ block: "center" });
		el?.focus({ preventScroll: true });
	}, []);

	const onGive = (answerId: string) => {
		setProblem(null);
		give.mutate(
			{ project, answerId },
			{
				onError: (error) =>
					setProblem({ answerId, text: talkError(error, "offer") }),
			},
		);
	};

	if (all.length === 0) return null;
	return (
		<ConversationView
			project={project}
			items={visible}
			earlier={earlier}
			onEarlier={onEarlier}
			offline={live.status === "offline"}
			cannotGive={
				live.status !== "offline"
					? cannotGive
					: startingUp
						? "I’m still starting up, so I can’t take that on yet."
						: "I can’t reach the daemon, so I can’t take that on yet."
			}
			givingId={give.isPending ? (give.variables?.answerId ?? null) : null}
			problem={problem}
			folded={folded}
			onGive={onGive}
			onFold={(id, fold) => foldOffer(project, id, fold)}
			onSeeNote={seeNote}
			navigate={navigate}
			onOpenTurn={onOpenTurn}
			onPutBack={onPutBack}
			titles={titles}
			virtual={virtual}
			listRef={listRef}
			onListEnd={setListEnd}
			showJump={unseen && !atEnd}
			onJump={jump}
		/>
	);
}
