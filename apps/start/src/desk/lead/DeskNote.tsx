import type { InboxItem } from "@mfw/daemon/inbox";
import type {
	CardOption,
	CardQuote,
	DecisionCard,
} from "@mfw/daemon/lead/cards";
import { quoteData } from "@mfw/daemon/lead/quote-data";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useMemo, useState } from "react";
import { useLive } from "../../lib/live";
import { useTRPC } from "../../lib/trpc";
import { DeskLink } from "../shell/DeskLink";
import { linkTo } from "../shell/scaffold-links";
import { useDeskLayout } from "../shell/useDeskLayout";
import { Button } from "../ui/Button";
import { Input } from "../ui/Form";
import { Note } from "../ui/Note";
import { Confirm } from "../ui/Sheet";
import { HoldToApprove } from "./HoldToApprove";
import { NotesSheet } from "./NotesSheet";
import {
	answerable,
	makeReceipt,
	type NoteActions,
	type NoteReceipt,
	screenOfNote,
	useNoteActions,
} from "./noteActions";
import {
	asideLine,
	foldedLine,
	groupNotes,
	heldBackLine,
	type PickedNotes,
	pickNote,
	promote,
} from "./pickNote";
import { addReceipt } from "./receiptStore";

/** Who wrote a quoted piece of text, said in words next to it. */
const BY_WORDS: Record<CardQuote["by"], string> = {
	agent: "an agent wrote this",
	lead: "the lead wrote this, unverified",
	repo: "from the project’s files",
	host: "mfw wrote this from its records",
};

/**
 * Text someone else wrote, shown as a quotation: plain text in a text node,
 * with who wrote it beside it, in the quote style and never in the lead's
 * voice. Markdown, HTML and instructions inside it are only characters.
 */
export function QuoteBlock({ quote }: { quote: CardQuote }) {
	return (
		<figure className="dk-quote" data-by={quote.by}>
			<figcaption>
				{quote.label} <span>{`(${BY_WORDS[quote.by]})`}</span>
			</figcaption>
			<blockquote>{quote.text}</blockquote>
		</figure>
	);
}

/** The options of a card that are answers (the rest are links and "got it"). */
const isOpen = (o: CardOption) => o.id === "open";

interface NoteCardProps {
	item: InboxItem;
	card: DecisionCard;
	canAnswer: { ok: boolean; why: string | null };
	busy: boolean;
	holdToApprove: boolean;
	navigate: (to: string) => void;
	onPress: (
		item: InboxItem,
		option: CardOption,
		input?: { text?: string },
	) => Promise<string | null>;
	defaultExpanded?: boolean;
}

/**
 * One note, open. Every word that is the lead's or the host's comes from the
 * card (server-rendered from host facts); what an agent wrote is quoted. The
 * buttons are disabled when the desk cannot hear the daemon.
 */
export function NoteCard({
	item,
	card,
	canAnswer,
	busy,
	holdToApprove,
	navigate,
	onPress,
	defaultExpanded = false,
}: NoteCardProps) {
	const [expanded, setExpanded] = useState(defaultExpanded);
	const [text, setText] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [confirming, setConfirming] = useState<CardOption | null>(null);
	const helpId = useId();
	const offline = !canAnswer.ok;

	const press = async (option: CardOption, input?: { text?: string }) => {
		setError(null);
		const failure = await onPress(item, option, input);
		if (failure) setError(failure);
		else if (option.id === "answer") setText("");
	};
	const ask = (option: CardOption) =>
		option.confirm ? setConfirming(option) : void press(option);

	const decisions = card.options.filter((o) => !isOpen(o) && o.id !== "answer");
	const answer = card.options.find((o) => o.id === "answer");
	const opens = card.options.filter(isOpen);
	// The answers an agent offered are its own text: each is drawn as sanitised, claim-marked data (and a chip with nothing left is not drawn); the choice sends what the agent offered.
	const offered = (
		item.answer?.mode === "options" ? item.answer.options.slice(0, 6) : []
	)
		.map((send) => ({ send, show: quoteData(send, 60, "agent") }))
		.filter((o) => o.show !== "");
	const primary = decisions.find((o) => o.primary);
	const others = decisions.filter((o) => o !== primary);

	const details = (
		<>
			{card.quotes.map((q) => (
				<QuoteBlock key={`${q.label}:${q.text}`} quote={q} />
			))}
			{card.facts.length > 0 ? (
				<dl className="dk-facts">
					{card.facts.map((f) => (
						<div key={f.label}>
							<dt>{f.label}</dt>
							<dd data-data={f.data ? "" : undefined}>{f.value}</dd>
						</div>
					))}
				</dl>
			) : null}
			{card.leadReason ? (
				<p className="dk-leadreason">
					<span>The lead&rsquo;s reason (unverified): </span>
					<q>{card.leadReason}</q>
				</p>
			) : null}
			{answer ? (
				<form
					className="dk-answer"
					onSubmit={(e) => {
						e.preventDefault();
						if (!offline && text.trim()) void press(answer, { text });
					}}
				>
					{offered.length > 0 ? (
						<fieldset className="dk-offer">
							<legend className="dk-sr">What it offered</legend>
							{offered.map((o) => (
								<Button
									key={o.send}
									size="sm"
									data-by="agent"
									disabled={offline || busy}
									onClick={() => void press(answer, { text: o.send })}
								>
									<q className="dk-offer__text">{o.show}</q>
								</Button>
							))}
						</fieldset>
					) : null}
					<Input
						label="Your answer goes to the agent"
						value={text}
						onChange={(e) => setText(e.target.value)}
						disabled={offline || busy}
						autoComplete="off"
					/>
					<Button
						type="submit"
						variant="primary"
						size="sm"
						pending={busy}
						disabled={offline || busy || text.trim() === ""}
					>
						{answer.label}
					</Button>
				</form>
			) : null}
			{expanded ? (
				<dl className="dk-happens" id={helpId}>
					{card.options.map((o) => (
						<div key={o.id}>
							<dt>{`If you choose \u201C${o.label}\u201D`}</dt>
							<dd>{o.consequence}</dd>
						</div>
					))}
				</dl>
			) : null}
			{error ? (
				<p className="dk-note__error" role="alert">
					{error}
				</p>
			) : null}
			{offline && canAnswer.why ? (
				<p className="dk-note__offline" role="status">
					{canAnswer.why}
				</p>
			) : null}
		</>
	);

	const hold = holdToApprove && primary?.hold === true;
	const actions = (
		<>
			{primary ? (
				hold ? (
					<HoldToApprove
						label={`${primary.label}`}
						onApprove={() => ask(primary)}
						disabled={offline}
						pending={busy}
						{...(expanded ? { describedBy: helpId } : {})}
					/>
				) : (
					<Button
						variant="primary"
						pending={busy}
						disabled={offline}
						onClick={() => ask(primary)}
					>
						{primary.label}
					</Button>
				)
			) : null}
			{others.map((o) => (
				<Button
					key={o.id}
					variant={o.id === "dismiss" || o.id === "later" ? "link" : "default"}
					pending={busy}
					disabled={offline}
					onClick={() => ask(o)}
				>
					{o.label}
				</Button>
			))}
			{opens.map((o) => (
				<DeskLink
					key={o.id}
					to={linkTo(screenOfNote(item), item.project)}
					navigate={navigate}
					className="dk-btn"
					data-variant={
						primary || others.length > 0 || answer ? "link" : "primary"
					}
					aria-label={`${o.label}: ${o.consequence}`}
				>
					{o.label}
				</DeskLink>
			))}
			<Button
				variant="link"
				aria-expanded={expanded}
				onClick={() => setExpanded((v) => !v)}
			>
				{expanded ? "Less" : "What happens?"}
			</Button>
		</>
	);

	return (
		<>
			<Note
				kind={card.look}
				title={card.title}
				from={<span>{card.from}</span>}
				details={details}
				actions={actions}
			>
				{card.why}
			</Note>
			<Confirm
				open={confirming !== null}
				onOpenChange={(open) => {
					if (!open) setConfirming(null);
				}}
				title={confirming?.label ?? ""}
				body={confirming?.consequence ?? ""}
				confirmLabel={confirming?.label ?? "Confirm"}
				tone="danger"
				onConfirm={() => {
					const o = confirming;
					setConfirming(null);
					if (o) void press(o);
				}}
			/>
		</>
	);
}

export interface DeskNoteViewProps {
	project: string;
	names: readonly string[];
	picked: PickedNotes;
	/** Every item of every desk, for the Notes sheet. */
	all: readonly InboxItem[];
	canAnswer: { ok: boolean; why: string | null };
	busy: ReadonlySet<string>;
	holdToApprove: boolean;
	navigate: (to: string) => void;
	press: NoteActions["press"];
	onReceipt: (r: NoteReceipt) => void;
	/** A note chosen from the sheet comes to the front. */
	onPromote: (id: string) => void;
	/** The note on the desk was set aside: it must not stay in front because it was chosen from the sheet. */
	onSetAside?: () => void;
	bringBack: NoteActions["bringBack"];
	sheetOpen: boolean;
	onSheetOpen: (open: boolean) => void;
	/** Test seams. */
	defaultExpanded?: boolean;
	sheetPortal?: boolean;
}

/**
 * The note on the desk. Exactly one note is prominent; the others are folded
 * into "N more can wait" and "I held back N smaller things", which open the
 * Notes sheet. Answering leaves a receipt line. Nothing here decides anything
 * by itself: no timer answers, no default is pressed.
 */
export function DeskNoteView(props: DeskNoteViewProps) {
	const {
		project,
		picked,
		canAnswer,
		busy,
		holdToApprove,
		navigate,
		press,
		onReceipt,
	} = props;
	const { note, folded, heldBack } = picked;
	const aside = picked.aside.length;
	const [notBack, setNotBack] = useState<string | null>(null);

	// The daemon records it first; only then is the note shown as waiting.
	const onBringBack = async (item: InboxItem) => {
		setNotBack(null);
		const result = await props.bringBack(item);
		if (result?.kind === "error") return setNotBack(result.message);
		if (result?.kind !== "receipt") return;
		onReceipt(makeReceipt(item, result.text, result.tone, Date.now()));
		props.onSheetOpen(false);
		if (item.project === project) props.onPromote(item.id);
		else navigate(linkTo({ kind: "plan" }, item.project));
	};

	const onPress: NoteCardProps["onPress"] = async (item, option, input) => {
		const result = await press(item, option, input);
		if (!result) return null;
		if (result.kind === "open") {
			navigate(linkTo(result.screen, item.project));
			return null;
		}
		if (result.kind === "error") return result.message;
		if (option.id === "later") props.onSetAside?.();
		onReceipt(makeReceipt(item, result.text, result.tone, Date.now()));
		return null;
	};

	return (
		<>
			{note?.card ? (
				<NoteCard
					key={note.id}
					item={note}
					card={note.card}
					canAnswer={canAnswer}
					busy={busy.has(note.id)}
					holdToApprove={holdToApprove}
					navigate={navigate}
					onPress={onPress}
					{...(props.defaultExpanded ? { defaultExpanded: true } : {})}
				/>
			) : null}
			{heldBack.length > 0 ? (
				<button
					type="button"
					className="dk-lead__held"
					onClick={() => props.onSheetOpen(true)}
				>
					{heldBackLine(heldBack.length)}
				</button>
			) : null}
			{folded.length > 0 ? (
				<button
					type="button"
					className="dk-lead__held"
					onClick={() => props.onSheetOpen(true)}
				>
					{foldedLine(folded.length)}
				</button>
			) : null}
			{/* A note set aside may be the only one: this line is then the way back to it. */}
			{aside > 0 ? (
				<button
					type="button"
					className="dk-lead__held"
					onClick={() => props.onSheetOpen(true)}
				>
					{asideLine(aside)}
				</button>
			) : null}
			<NotesSheet
				open={props.sheetOpen}
				onOpenChange={props.onSheetOpen}
				groups={groupNotes(props.all, project)}
				current={project}
				names={props.names}
				navigate={navigate}
				onPromote={(id) => {
					props.onPromote(id);
					props.onSheetOpen(false);
				}}
				onBringBack={(item) => void onBringBack(item)}
				failure={notBack}
				canBringBack={canAnswer.ok}
				{...(props.sheetPortal === false ? { portal: false } : {})}
			/>
		</>
	);
}

/**
 * The container: reads `inbox.list`, knows whether the daemon can be heard,
 * keeps the receipts and the sheet. A note is answerable only while the live
 * channel is connected and the list is current.
 */
export function DeskNote({
	project,
	names,
	navigate,
}: {
	project: string;
	names: readonly string[];
	navigate: (to: string) => void;
}) {
	const trpc = useTRPC();
	const live = useLive();
	const layout = useDeskLayout();
	const list = useQuery(trpc.inbox.list.queryOptions());
	const actions = useNoteActions();
	const [sheetOpen, setSheetOpen] = useState(false);
	const [pinned, setPinned] = useState<string | null>(null);
	const [announce, setAnnounce] = useState("");

	const items = list.data?.items;
	const picked = useMemo(
		() => promote(pickNote(items ?? [], project), pinned),
		[items, project, pinned],
	);
	const canAnswer = answerable({
		live: live.status,
		listFailed: list.isError || list.isRefetchError,
		loaded: items !== undefined,
	});

	const noteId = picked.note?.id ?? null;
	const title = picked.note?.card?.title ?? null;
	// A new note is announced once, when it first becomes the one on the desk.
	// biome-ignore lint/correctness/useExhaustiveDependencies: announce on the note's identity, not on its text
	useEffect(() => {
		setAnnounce(title ? `A note for you: ${title}` : "");
	}, [noteId]);

	return (
		<>
			<p className="dk-sr" role="status" aria-live="polite">
				{announce}
			</p>
			<DeskNoteView
				project={project}
				names={names}
				picked={picked}
				all={items ?? []}
				canAnswer={canAnswer}
				busy={actions.busy}
				holdToApprove={layout.phone}
				navigate={navigate}
				press={actions.press}
				onReceipt={addReceipt}
				onPromote={setPinned}
				onSetAside={() => setPinned(null)}
				bringBack={actions.bringBack}
				sheetOpen={sheetOpen}
				onSheetOpen={setSheetOpen}
			/>
		</>
	);
}
