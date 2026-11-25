import type { Glance } from "@mfw/daemon/lead/types";
import {
	type ChangeEvent,
	type KeyboardEvent,
	type RefObject,
	useCallback,
	useEffect,
	useId,
	useMemo,
	useRef,
	useState,
} from "react";
import { useKeyBindings } from "../../lib/keyboard";
import { useLive } from "../../lib/live";
import { SendIcon } from "../shell/icons";
import { Chip } from "../ui/Chip";
import { CHAT_CHARS, chatRows, offerOpen } from "./chatRows";
import { talkError } from "./deskError";
import { type QuickReply, quickReplies } from "./quickReplies";
import {
	boxHeight,
	canSend,
	charsLeft,
	enterSends,
	newKey,
	rowsFor,
} from "./talkRules";
import { useAsk, useChatThread, useFoldedOffers } from "./useChat";

/** Why the box is asleep when the daemon cannot be heard; the words stay where they are. */
export const OFFLINE_WHY =
	"I can’t reach the daemon right now, so I can’t hear you. What you typed stays here.";

/**
 * The one input, and the quick replies above it. Everything typed is a
 * question to the lead (`chatAsk`): a sentence that asks for something is
 * heard as a request and offered back, and only the offer's own button gives
 * direction. There is no mic until voice is built (a mic that does nothing
 * would be a fake), and no second way to send.
 *
 *  - Enter sends, Shift+Enter is a new line (not while an input method is
 *    composing), the box grows to five lines and then scrolls;
 *  - the submit key belongs to the text: a double press, or a retry after a
 *    lost reply, is the same question, and editing the words makes a new one;
 *  - a refusal (too many questions, offline, too long) is said under the box in
 *    the host's sentence, and the words stay in it;
 *  - `i` or `/` focuses the box from anywhere on the desk, and is ignored
 *    while typing in any field.
 */
export function Talk({
	project,
	counts,
	hasNote,
	inputRef,
}: {
	project: string;
	/** `lead.glance`'s counts; null until it arrives. */
	counts: Glance["counts"] | null;
	hasNote: boolean;
	inputRef?: RefObject<HTMLTextAreaElement | null>;
}) {
	const live = useLive();
	const thread = useChatThread(project);
	const folded = useFoldedOffers(project);
	const ask = useAsk(project);
	const [text, setText] = useState("");
	const [problem, setProblem] = useState<string | null>(null);
	const key = useRef<string | null>(null);
	const latest = useRef(text);
	latest.current = text;
	const own = useRef<HTMLTextAreaElement | null>(null);
	const box = inputRef ?? own;
	const whyId = useId();

	const offline = live.status === "offline";
	const pending = (thread.data?.pending ?? 0) > 0;
	const rows = useMemo(() => chatRows(thread.data?.entries), [thread.data]);
	const quick = quickReplies({
		offline,
		pending,
		offerOpen: offerOpen(rows, folded),
		hasNote,
		counts,
	});

	// The box grows with its text to five lines. Measured, so a wrapped line counts too.
	// biome-ignore lint/correctness/useExhaustiveDependencies: measure after every change of the text
	useEffect(() => {
		const el = box.current;
		if (!el) return;
		el.style.height = "auto";
		const line = Number.parseFloat(getComputedStyle(el).lineHeight) || 24;
		el.style.height = `${boxHeight(el.scrollHeight, line)}px`;
	}, [text, box]);

	useKeyBindings([
		{
			key: "i",
			label: "Talk to the lead",
			group: "Desk",
			run: (e) => {
				e.preventDefault();
				box.current?.focus();
			},
		},
		{
			key: "/",
			label: "Talk to the lead",
			group: "Desk",
			hidden: true,
			run: (e) => {
				e.preventDefault();
				box.current?.focus();
			},
		},
	]);

	const send = useCallback(
		(words: string, sendKey: string, fromBox: boolean) => {
			if (offline || ask.isPending || !canSend(words, CHAT_CHARS)) return;
			setProblem(null);
			ask.mutate(
				{ project, text: words, key: sendKey },
				{
					onSuccess: () => {
						if (!fromBox) return;
						key.current = null;
						// Only what was sent is cleared: words typed while it was in flight stay.
						if (latest.current === words) setText("");
					},
					onError: (error) => setProblem(talkError(error, "ask")),
				},
			);
		},
		[ask, offline, project],
	);
	const submit = () => {
		key.current ??= newKey();
		send(text, key.current, true);
	};
	const onChange = (e: ChangeEvent<HTMLTextAreaElement>) => {
		key.current = null;
		setProblem(null);
		setText(e.target.value);
	};
	const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
		if (!enterSends({ ...e, isComposing: e.nativeEvent.isComposing })) return;
		e.preventDefault();
		submit();
	};
	const remaining = charsLeft(text, CHAT_CHARS);
	const blocked = offline || ask.isPending || !canSend(text, CHAT_CHARS);

	return (
		<div className="dk-lead__talk">
			{quick.length > 0 ? (
				<nav className="dk-quick" aria-label="Quick replies">
					{quick.map((q: QuickReply) => (
						<Chip
							key={q.id}
							kind="default"
							onClick={() => send(q.text, newKey(), false)}
							aria-disabled={ask.isPending ? true : undefined}
						>
							{q.label}
						</Chip>
					))}
				</nav>
			) : null}
			<form
				className="dk-composer"
				aria-label="Talk to the lead"
				data-offline={offline ? "" : undefined}
				onSubmit={(e) => {
					e.preventDefault();
					submit();
				}}
			>
				<textarea
					ref={box}
					id="dk-lead-input"
					className="dk-composer__input"
					aria-label="Talk to the lead"
					aria-describedby={
						offline || problem || remaining !== null ? whyId : undefined
					}
					placeholder="Say anything…"
					rows={rowsFor(text)}
					maxLength={CHAT_CHARS}
					disabled={offline}
					autoComplete="off"
					enterKeyHint="send"
					value={text}
					onChange={onChange}
					onKeyDown={onKeyDown}
				/>
				<button
					type="submit"
					className="dk-composer__send"
					aria-label="Send"
					disabled={blocked}
				>
					<SendIcon />
				</button>
			</form>
			<p
				id={whyId}
				className="dk-talk__why"
				role={problem ? "alert" : undefined}
				hidden={!offline && !problem && remaining === null}
			>
				{offline
					? OFFLINE_WHY
					: (problem ??
						(remaining !== null ? `${remaining} characters left` : ""))}
			</p>
		</div>
	);
}
