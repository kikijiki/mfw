import type { InboxItem } from "@mfw/daemon/inbox";
import type {
	CardOption,
	CardQuote,
	DecisionCard,
} from "@mfw/daemon/lead/cards";
import { quoteData } from "@mfw/daemon/lead/quote-data";
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useEffect, useId, useMemo, useState } from "react";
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
	readingLine,
} from "./pickNote";
import { Revealed } from "./Revealed";
import { addReceipt } from "./receiptStore";
import { StopRequiring } from "./StopRequiring";

/** Who wrote a quoted piece of text, said in words next to it. */
const BY_WORDS: Record<CardQuote["by"], string> = {
	agent: "an agent wrote this",
	lead: "the lead wrote this, unverified",
	repo: "from the project’s files",
	host: "mfw wrote this from its records",
	record: "copied from a record, not mfw’s words",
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

const COMMAND_LABEL = "A command you have not approved";
const COMMAND_CUT =
	"Too long to show whole. A yes does not cover its reuse: the lead asks when it uses it again.";

/**
 * A command a held call would put on a task: what the owner's yes is to, so it
 * is whole, with no scroll of its own, and every character that is not plain
 * ASCII is named by its code. Written by the lead, and framed as its quote.
 */
function CommandBlock({
	command,
}: {
	command: NonNullable<DecisionCard["commands"]>[number];
}) {
	return (
		<figure className="dk-quote dk-command" data-by="lead">
			<figcaption>
				{COMMAND_LABEL} <span>{`(${BY_WORDS.lead})`}</span>
				{/* Outside the frame, where no command can write it. */}
				<span data-testid="note-command-exit">
					{` It must exit with code ${command.exit}.`}
				</span>
			</figcaption>
			<blockquote>
				<bdi dir="ltr" data-testid="note-command">
					“<Revealed value={command.value} />”
				</bdi>
			</blockquote>
			{command.whole ? null : (
				<p>
					{`${command.more} more characters are not shown. `}
					{COMMAND_CUT}
				</p>
			)}
		</figure>
	);
}

/** What the field of a raise asks for, in the budget's unit. */
const RAISE_LABEL: Record<NonNullable<CardOption["amount"]>["unit"], string> = {
	usd: "How much to add, in dollars",
	tokens: "How many tokens to add",
	slot_hours: "How many slot-hours to add",
};

/** What the field holds, when it is an amount above zero. */
function typedAmount(typed: string): number | null {
	const n = Number(typed.trim() || "x");
	return Number.isFinite(n) && n > 0 ? n : null;
}

function amountWords(
	n: number,
	unit: NonNullable<CardOption["amount"]>["unit"],
): string {
	const v = Math.round(n * 1e6) / 1e6;
	return unit === "usd"
		? `$${Number.isInteger(v) ? v : v.toFixed(2)}`
		: unit === "tokens"
			? `${v} tokens`
			: `${v} slot-hours`;
}

/** "Raise the limit by $25"; the bare label while the field holds no amount. */
function raiseLabel(
	label: string,
	unit: NonNullable<CardOption["amount"]>["unit"],
	typed: string,
): string {
	const n = typedAmount(typed);
	return n === null ? label : `${label} by ${amountWords(n, unit)}`;
}

/**
 * What a budget's raise does to the numbers, for the amount the field holds. It
 * mirrors the daemon's rule: the amount is added to the limit in force, and the
 * owner's setting moves only when the new limit passes it.
 */
function raisePreview(
	amount: NonNullable<CardOption["amount"]>,
	typed: string,
): string | null {
	const n = typedAmount(typed);
	const { cap, setting, other, unit } = amount;
	if (n === null || cap === undefined || setting === undefined) return null;
	const sum = Math.round((cap + n) * 1e6) / 1e6;
	const after = unit === "tokens" ? Math.ceil(sum) : sum;
	const words = (v: number) => amountWords(v, unit);
	const mine =
		after > setting
			? `Your setting goes up from ${words(setting)} to ${words(after)}.`
			: `Your setting stays ${words(setting)}.`;
	const bound =
		other != null && other < after
			? ` Your other limit of ${words(other)} still applies, so the limit in force would be ${words(other)}.`
			: "";
	return `Raising by ${words(n)} makes it ${words(after)}. ${mine}${bound}`;
}

function Facts({ facts }: { facts: DecisionCard["facts"] }) {
	if (facts.length === 0) return null;
	return (
		<dl className="dk-facts">
			{facts.map((f) => (
				<div key={f.label}>
					<dt>{f.label}</dt>
					<dd data-data={f.data ? "" : undefined}>{f.value}</dd>
				</div>
			))}
		</dl>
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
		input?: { text?: string; amount?: number },
	) => Promise<string | null>;
	defaultExpanded?: boolean;
	/** What the red branch's note can be stopped for (`StopRequiring`). */
	stop?: ReactNode;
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
	stop,
}: NoteCardProps) {
	const [expanded, setExpanded] = useState(defaultExpanded);
	const [text, setText] = useState("");
	// What a raise adds: the host's suggestion until the owner writes another.
	const raise = card.options.find((o) => o.amount !== undefined);
	const [typed, setTyped] = useState<string | null>(null);
	const amountText = typed ?? String(raise?.amount?.suggested ?? "");
	const [error, setError] = useState<string | null>(null);
	const [confirming, setConfirming] = useState<CardOption | null>(null);
	const helpId = useId();
	const offline = !canAnswer.ok;

	const press = async (
		option: CardOption,
		input?: { text?: string; amount?: number },
	) => {
		setError(null);
		const failure = await onPress(
			item,
			option,
			option.amount ? { amount: Number(amountText.trim() || "x") } : input,
		);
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
	const found = decisions.find((o) => o.primary);
	// The raise's button says the amount it will add, as the field holds it.
	const primary = found?.amount
		? {
				...found,
				label: raiseLabel(found.label, found.amount.unit, amountText),
			}
		: found;
	const others = decisions.filter((o) => o !== found);

	const preview = raise?.amount ? raisePreview(raise.amount, amountText) : null;
	// A note that asks about an amount leads with what the answer turns on: the
	// figures, what the raise does and its field come before the long reason, so
	// all three are in the first view above the buttons, on a phone too.
	const amountFirst = raise?.amount !== undefined;
	const details = (
		<>
			<Facts facts={card.facts.filter((f) => f.first)} />
			{raise?.amount ? (
				<form
					className="dk-answer"
					onSubmit={(e) => {
						// Enter in the field raises nothing: spending takes the button.
						e.preventDefault();
					}}
				>
					{/* Above its field: the note's sticky buttons cover what comes after. Always in the page, so a screen reader hears it change. */}
					{raise.amount.cap !== undefined ? (
						<p className="dk-raise" aria-live="polite">
							{preview}
						</p>
					) : null}
					<Input
						label={RAISE_LABEL[raise.amount.unit]}
						value={amountText}
						onChange={(e) => setTyped(e.target.value)}
						disabled={offline || busy}
						inputMode="decimal"
						autoComplete="off"
					/>
				</form>
			) : null}
			{amountFirst ? <p className="dk-note__body">{card.why}</p> : null}
			{card.commands?.map((command, i) => (
				// The list is read whole and never reordered.
				// biome-ignore lint/suspicious/noArrayIndexKey: two cut ones may read alike
				<CommandBlock key={i} command={command} />
			))}
			{card.quotes.map((q) => (
				<QuoteBlock key={`${q.label}:${q.text}`} quote={q} />
			))}
			<Facts facts={card.facts.filter((f) => !f.first)} />
			{stop}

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
				{...(amountFirst
					? { className: "dk-note--amount" }
					: card.commands
						? { className: "dk-note--command" }
						: {})}
			>
				{amountFirst ? null : card.why}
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
	/** The red branch's note's own action, which reads the daemon itself. */
	renderStop?: (item: InboxItem) => ReactNode;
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
	// The sheet lists the notes to read; when no other line opens it, this one
	// does, so no note is ever on a desk with no way to it.
	const reading =
		heldBack.length === 0 && folded.length === 0 && aside === 0
			? picked.reading.length
			: 0;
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
					{...(note.redFor?.length && props.renderStop
						? { stop: props.renderStop(note) }
						: {})}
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
			{reading > 0 ? (
				<button
					type="button"
					className="dk-lead__held"
					onClick={() => props.onSheetOpen(true)}
				>
					{readingLine(reading)}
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
				renderStop={(item) => (
					<StopRequiring item={item} offline={!canAnswer.ok} />
				)}
			/>
		</>
	);
}
