import {
	quoteData,
	quoteName,
	sanitizeData,
} from "@mfw/daemon/lead/quote-data";
import { LOGIN_HOLDER } from "@mfw/daemon/lead/run-phase";
import {
	useMutation,
	useQueries,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { type CSSProperties, useEffect, useRef, useState } from "react";
import { afterLeadHold, ownerHolds } from "../../lib/holds";
import { useLive } from "../../lib/live";
import { useSeenCursor } from "../../lib/seen";
import { useToast } from "../../lib/toast";
import { type RouterOutputs, useTRPC } from "../../lib/trpc";
import { Face } from "../motion";
import { DeskLink } from "../shell/DeskLink";
import { DESK_LIST_CHARS, deskLabel } from "../shell/deskLabel";
import {
	type DeskStripView,
	type DeskTab,
	faceLabel,
} from "../shell/deskStrip";
import { DRAWN, MiniFace } from "../shell/MiniFace";
import { useStartingUp } from "../shell/StartingScreen";
import { linkTo } from "../shell/scaffold-links";
import { useDeskLayout } from "../shell/useDeskLayout";
import { Button } from "../ui/Button";
import { ErrorLine, Loading } from "../ui/States";
import { useAppearance } from "../ui/useAppearance";
import { Conversation, NOTE_ID } from "./Conversation";
import { DeskNote, QuoteBlock } from "./DeskNote";
import { deskError } from "./deskError";
import { useDeskDispatch, useRoomDispatch } from "./dispatch";
import { FaceMenu } from "./FaceMenu";
import { glanceInput } from "./glanceInput";
import { greeting } from "./greeting";
import { HeldPods } from "./HeldPods";
import { leftWhen } from "./leftWhen";
import { Narration } from "./Narration";
import { presenceOf } from "./presence";
import { useReadingPlace } from "./readingPlace";
import { type RoomDesk, roomLine } from "./roomLine";
import { Talk } from "./Talk";

/** The hour on this device, known only after mount (the server's clock is not the owner's). */
function useLocalHour(): number | null {
	const [hour, setHour] = useState<number | null>(null);
	useEffect(() => setHour(new Date().getHours()), []);
	return hour;
}

/** On a phone the bar has no Lamp button, so the face menu carries it. */
function usePhoneLight(phone: boolean) {
	const appearance = useAppearance();
	const lamp = appearance.resolved === "lamp";
	return phone
		? { lamp, toggle: () => appearance.setLight(lamp ? "day" : "lamp") }
		: undefined;
}

export interface LeadSideProps {
	project: string;
	/** Every desk's short name context, for naming this one. */
	names: readonly string[];
	/** The strip's own read of this desk: the face to wear until the glance arrives. */
	tab?: DeskTab | undefined;
	navigate: (to: string) => void;
	/** The phone's strip that opens the screen as a sheet; sits between the thread and the talk row. */
	strip?: React.ReactNode;
}

/**
 * The lead's side of a desk: the face and what it is doing, the one big line
 * (the server's narration, claim spans and all), the "you left here" mark, the
 * one note waiting, the quick shortcuts and the input.
 *
 * Everything shown is read from `lead.glance` and the live channel. The face
 * is `presenceOf` over those records. Nothing on this side is written by the
 * client: not a status word, not a claim class.
 */
/** The desk's face is as big as the stylesheet says (lead.css `--dk-lead-face`): the server's HTML has the phone's size from the first paint, where a size picked in the browser would move the lines beside and under it. */
const LEAD_FACE = {
	width: "var(--dk-lead-face)",
	height: "var(--dk-lead-face)",
	"--fs": "var(--dk-lead-face)",
} as CSSProperties;

export function LeadSide({
	project,
	names,
	tab,
	navigate,
	strip,
}: LeadSideProps) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const { toast } = useToast();
	const layout = useDeskLayout();
	const live = useLive();
	const startingUp = useStartingUp();
	const hour = useLocalHour();
	const light = usePhoneLight(layout.phone);
	const glance = useQuery({
		...trpc.lead.glance.queryOptions(glanceInput(project)),
		// The live channel invalidates it on every batch of records; this only covers a quiet, healthy desk.
		refetchInterval: 5 * 60_000,
	});
	const dispatch = useDeskDispatch(project);
	// the note's own read (`DeskNote`, the same query as the strip's)
	const inbox = useQuery(trpc.inbox.list.queryOptions());

	// The seen cursor lives on the server: this keeps it read, brings an old per-device marker across once, and re-reads the glance when another device marks.
	useSeenCursor(project);

	const afterBrainChange = () => {
		void queryClient.invalidateQueries(
			trpc.lead.glance.queryFilter({ project }),
		);
		void queryClient.invalidateQueries(trpc.brain.states.queryFilter());
	};
	// A failure is said here, in place, in the host's own sentence; the app's red toast would print the server's message and fix text.
	const [problem, setProblem] = useState<string | null>(null);
	const said = {
		meta: { toast: false },
		onError: (error: unknown) => setProblem(deskError(error)),
	} as const;
	const setPaused = useMutation(
		trpc.brain.setPaused.mutationOptions({
			...said,
			onSuccess: (view, vars) => {
				setProblem(null);
				afterBrainChange();
				toast({
					tone: "info",
					title: afterLeadHold(vars.paused, view.holds),
				});
			},
		}),
	);
	const resetCircuit = useMutation(
		trpc.brain.resetCircuit.mutationOptions({
			...said,
			onSuccess: () => {
				setProblem(null);
				afterBrainChange();
			},
		}),
	);
	const resetBreaker = useMutation(
		trpc.brain.resetActBreaker.mutationOptions({
			...said,
			onSuccess: () => {
				setProblem(null);
				afterBrainChange();
			},
		}),
	);

	const g = glance.data;
	const known = presenceOf({
		brain: g?.presence.brain,
		liveRuns: g?.presence.liveRuns ?? 0,
		reviewsWaiting: g?.presence.reviewsWaiting ?? 0,
		actItems: g?.presence.actItems ?? 0,
		chatPending: g?.presence.chatPending ?? 0,
		directionsOpen: g?.presence.directionsOpen ?? 0,
		breakerOpen: g?.presence.breakerOpen ?? false,
		stuckItem: g?.presence.stuckItem ?? false,
		spendPause: g?.presence.spendPause ?? false,
		live: live.status,
		startingUp,
	});
	// Until the glance arrives the face is the strip's (the same records, fewer of them), never "no lead".
	const presence =
		g !== undefined || live.status === "offline"
			? known
			: tab
				? {
						...known,
						face: DRAWN[tab.face],
						words: tab.label.charAt(0).toLowerCase() + tab.label.slice(1),
					}
				: { ...known, face: "asleep" as const, words: "looking at the desk…" };
	const name = deskLabel(project, names, DESK_LIST_CHARS);
	const go = (screen: Parameters<typeof linkTo>[0]) => () =>
		navigate(linkTo(screen, project));
	const thread = useRef<HTMLDivElement | null>(null);
	// The divider, leaning in and the window rewrap every line: the reader stays on theirs.
	useReadingPlace(thread);

	const brain = g?.presence.brain;
	const stuck = presence.mood === "stuck";
	const off = presence.mood === "off" && g !== undefined;
	// The marker is there whenever the owner has a seen cursor; with none (a desk never looked at) it is absent by design.
	const left = g !== undefined && g.cursor > 0;

	return (
		<div className="dk-lead" data-mood={presence.mood}>
			<div className="dk-lead__who">
				<FaceMenu
					kind="desk"
					name={name}
					// "Carry on" lifts the owner's own pause, so it is offered only for that one.
					paused={brain ? ownerHolds(brain.holds) : null}
					canHold={g !== undefined && brain?.enabled === true}
					onHold={(paused) => setPaused.mutate({ project, paused })}
					onSince={go({ kind: "since" })}
					onPlan={go({ kind: "notebook" })}
					onSettings={go({ kind: "desk-settings" })}
					dispatch={dispatch}
					{...(light ? { light } : {})}
					trigger={
						<button
							type="button"
							className="dk-lead__face"
							aria-label={`“${quoteName(name, DESK_LIST_CHARS)}”'s lead. Open options`}
						>
							<Face state={presence.face} style={LEAD_FACE} />
						</button>
					}
				/>
				<div className="dk-lead__text">
					<strong>{`${name}\u2019s lead`}</strong>
					<span aria-live="polite">{presence.words}</span>
				</div>
			</div>

			{/* What the lead's state says arrives with the glance, after the first paint: it lies over the top of the conversation (a slot of no height), so nothing below moves for it. */}
			{off ? (
				<div className="dk-lead__over">
					<div className="dk-lead__banner" role="status">
						<span>No lead is configured for this project.</span>{" "}
						<DeskLink
							to={linkTo({ kind: "desk-settings" }, project)}
							navigate={navigate}
						>
							Open this desk&rsquo;s settings
						</DeskLink>
					</div>
				</div>
			) : null}
			{stuck ? (
				<div className="dk-lead__over">
					<div className="dk-lead__banner" role="status">
						<span>
							I&rsquo;ve stopped making decisions. The agents keep working.
						</span>{" "}
						{g?.presence.breakerOpen ? (
							<Button
								variant="link"
								size="sm"
								pending={resetBreaker.isPending}
								onClick={() => resetBreaker.mutate({ project })}
							>
								Let me act again
							</Button>
						) : (
							<Button
								variant="link"
								size="sm"
								pending={resetCircuit.isPending}
								onClick={() => resetCircuit.mutate({ project })}
							>
								Try again
							</Button>
						)}
					</div>
				</div>
			) : null}

			{brain?.waitingForLogin && live.status !== "offline" && !stuck ? (
				<LoginWait wait={brain.waitingForLogin} />
			) : null}

			{problem ? (
				<div className="dk-lead__banner" role="alert">
					<span>{problem}</span>
				</div>
			) : null}

			<div
				ref={thread}
				className="dk-lead__thread"
				role="log"
				aria-label="The conversation"
			>
				{glance.isPending ? (
					<Loading label="Looking at the desk" />
				) : glance.isError && !g ? (
					<ErrorLine
						action={
							<Button
								variant="link"
								size="sm"
								onClick={() => void glance.refetch()}
							>
								Try again
							</Button>
						}
					>
						I can&rsquo;t read the desk right now.{" "}
					</ErrorLine>
				) : g ? (
					<>
						{left ? (
							<LeftMark
								when={
									hour !== null && g.cursorAt !== null
										? leftWhen(g.cursorAt, Date.now())
										: null
								}
							/>
						) : null}
						<Narration
							spans={g.narration.spans}
							tone={g.narration.tone}
							{...(hour !== null ? { greeting: greeting(hour) } : {})}
						/>
						<div id={NOTE_ID} className="dk-lead__notes" tabIndex={-1}>
							<DeskNote project={project} names={names} navigate={navigate} />
						</div>
					</>
				) : null}
				{/* What stands above the conversation (the lead's line from the glance, the note from the inbox) is drawn first, or settled as unreadable: added later it would push every message already on the screen. */}
				{glance.isPending || inbox.isPending ? null : (
					<Conversation
						project={project}
						navigate={navigate}
						scroller={thread}
						onOpenTurn={
							layout.phone
								? (to) => {
										navigate(to);
										layout.setSheetOpen(true);
									}
								: undefined
						}
						onPutBack={(back) => {
							// The owner is reading the conversation: putting the screen back must not cover it. No "from": at `back` already there is no move to be quiet about.
							layout.quiet.expect(back, "");
							navigate(back);
						}}
						cannotGive={
							off
								? "No lead is configured here, so I can\u2019t take that on."
								: null
						}
					/>
				)}
			</div>

			{strip}
			<Talk
				key={project}
				project={project}
				counts={g?.counts ?? null}
				hasNote={g?.note != null}
			/>
		</div>
	);
}

type Waiting = NonNullable<
	NonNullable<Parameters<typeof presenceOf>[0]["brain"]>["waitingForLogin"]
>;

/** On the lead's own side, a lead holding the login is another one. */
const HOLDER_BESIDE_LEAD: Record<Waiting["holder"], string> = {
	...LOGIN_HOLDER,
	brain: "Another lead\u2019s turn",
};

/**
 * What a run left behind keeps the login: no kind of login is why, and an API
 * key is no way round it that mfw can offer here.
 */
const LEFTOVER_SAID =
	"I can\u2019t take my turn yet. A process left over from an earlier run still has the Codex login. mfw ends what a run leaves behind, and I take my turn once it is gone. Nothing is lost. If it stays, a note will say which process to end.";
/** Nobody has the login: mfw cannot give it out, and only the owner ends this. */
const RECORD_SAID =
	"I can’t take my turn yet. mfw cannot give the Codex login to anyone safely, and only you can fix that. A note says how, and I take my turn after it. Nothing is lost.";
const CHATGPT_RULE = "a ChatGPT login serves one Codex at a time.";
const CHATGPT_WAY = "With an API key, Codex agents run side by side.";
/** A moved or hand-made login: it may be an API key, so it is not called ChatGPT. */
const UNKNOWN_RULE =
	"I don\u2019t know what kind of login it is, so one Codex uses it at a time.";
const UNKNOWN_WAY =
	"If it is an API key, sign in again with mfw agents login codex and Codex agents run side by side.";

/** Why the lead is silent, and what ends it. The task's title is a quotation. */
function LoginWait({ wait }: { wait: Waiting }) {
	return (
		<div className="dk-lead__banner" role="status">
			<span>
				{wait.holder === "leftover"
					? LEFTOVER_SAID
					: wait.holder === "record"
						? RECORD_SAID
						: `I can\u2019t take my turn yet. ${HOLDER_BESIDE_LEAD[wait.holder]} has the Codex login, and ${wait.chatgpt ? CHATGPT_RULE : UNKNOWN_RULE} Nothing is lost: I take my turn when it is free. ${wait.chatgpt ? CHATGPT_WAY : UNKNOWN_WAY}`}
			</span>
			{wait.task ? (
				<QuoteBlock
					quote={{
						by: "repo",
						label: "The task it is working on",
						text: sanitizeData(wait.task.title, 160),
					}}
				/>
			) : null}
		</div>
	);
}

/**
 * A thin warm rule where the owner last looked: "you left here, yesterday
 * 18:40". The time is read in the browser (its clock and zone) so it appears
 * after mount; until then the line is just "you left here".
 */
function LeftMark({ when }: { when: string | null }) {
	return (
		<p className="dk-leftmark">
			<span>{when ? `you left here, ${when}` : "you left here"}</span>
		</p>
	);
}

/** At most this much of a folder's path is quoted. */
const FOLDER_CHARS = 300;

/**
 * A configured desk the server did not attach because of the identity its
 * folder states. Only Home can say it: such a desk is on no strip, and there
 * may be no desk at all. Its name and the other folder's path are quoted data.
 */
function RefusedDesk({
	refusal,
}: {
	refusal: RouterOutputs["system"]["refusedDesks"][number];
}) {
	const name = quoteName(refusal.project, DESK_LIST_CHARS);
	const folder = quoteData(refusal.folder, FOLDER_CHARS, "repo");
	return (
		<p className="dk-lead__banner dk-lead__banner--refused" role="status">
			{refusal.shared
				? `The desk “${name}” is not here. Its folder and “${folder}” carry the identity of one project, from an earlier version of mfw, and nothing it kept says which is the original. Both folders were left as they were. In the folder that is the copy, never in the original, delete .mfw/state/project.json, then restart the server.`
				: `The desk “${name}” is not here. This machine knows the project its folder states at “${folder}”. If this folder is a copy, delete .mfw/state/project.json in it, then restart the server. If it is the project, moved here, stop the server and run mfw adopt-database with its path.`}
		</p>
	);
}

/**
 * Home's side: no lead of its own. The face is the room (three leads), the
 * line is put together from every desk's glance, each desk is one slip you can
 * walk into, and the count of notes is the inbox's own.
 */
export function HomeSide({
	view,
	navigate,
	strip,
}: {
	view: DeskStripView;
	navigate: (to: string) => void;
	strip?: React.ReactNode;
}) {
	const trpc = useTRPC();
	const live = useLive();
	const startingUp = useStartingUp();
	const hour = useLocalHour();
	const dispatch = useRoomDispatch();
	const light = usePhoneLight(useDeskLayout().phone);
	const names = view.tabs.map((t) => t.project);
	const refused = useQuery(trpc.system.refusedDesks.queryOptions()).data ?? [];
	const glances = useQueries({
		queries: names.map((project) =>
			trpc.lead.glance.queryOptions(glanceInput(project)),
		),
	});
	const desks: RoomDesk[] = view.tabs.map((t, i) => {
		const g = glances[i]?.data;
		return {
			name: deskLabel(t.project, names, DESK_LIST_CHARS),
			counts: g
				? {
						working: g.counts.working,
						needsYou: g.counts.needsYou,
						reviewsWaiting: g.counts.reviewsWaiting,
						unfinished: g.counts.unfinished,
					}
				: null,
			stuck: t.face === "stuck",
		};
	});
	const offline = live.status === "offline";
	const waiting = view.needsTotal;
	const words =
		view.tabs.length === 0
			? view.listed
				? refused.length > 0
					? "No desk is open"
					: "No desks yet"
				: "looking at the desks…"
			: offline
				? startingUp
					? "still starting up"
					: "can't reach the daemon"
				: waiting > 0
					? `${waiting} ${waiting === 1 ? "thing waits" : "things wait"} for you`
					: "Nothing waits for you";
	return (
		<div className="dk-lead" data-home="true">
			<div className="dk-lead__who">
				<FaceMenu
					kind="home"
					onCapacity={() =>
						navigate(linkTo({ kind: "capacity", tab: "overview" }, null))
					}
					onSettings={() => navigate(linkTo({ kind: "settings" }, null))}
					dispatch={dispatch}
					{...(light ? { light } : {})}
					trigger={
						<button
							type="button"
							className="dk-lead__face"
							aria-label="All your leads. Open options"
						>
							<Face
								state={offline ? "offline" : waiting > 0 ? "waiting" : "asleep"}
								variant="room"
								size={58}
							/>
						</button>
					}
				/>
				<div className="dk-lead__text">
					<strong>All your leads</strong>
					<span aria-live="polite">{words}</span>
				</div>
			</div>
			<div className="dk-lead__thread" role="log" aria-label="All the desks">
				{refused.map((r) => (
					<RefusedDesk key={r.project} refusal={r} />
				))}
				<HeldPods>
					<p>
						<DeskLink
							to={linkTo({ kind: "capacity", tab: "runpod" }, null)}
							navigate={navigate}
						>
							The RunPod page
						</DeskLink>
					</p>
				</HeldPods>
				{view.tabs.length > 0 ? (
					<>
						<Narration
							spans={roomLine(desks)}
							{...(hour !== null ? { greeting: greeting(hour) } : {})}
						/>
						<ul className="dk-slips">
							{view.tabs.map((t) => (
								<li key={t.project}>
									<DeskLink
										to={linkTo({ kind: "plan" }, t.project)}
										navigate={navigate}
										className="dk-slip-line"
									>
										<MiniFace state={t.face} ring={t.needs > 0} size="m" />
										<span className="dk-slip-line__name">
											{deskLabel(t.project, names, DESK_LIST_CHARS)}
										</span>
										<span className="dk-slip-line__what">
											{faceLabel(t.face, {
												needs: t.needs,
												runs: t.runs,
												reviews: t.reviews,
												open: t.open,
											})}
										</span>
									</DeskLink>
								</li>
							))}
						</ul>
						{waiting > 0 ? (
							<p className="dk-lead__held dk-lead__held--plain">
								{waiting === 1
									? "One note is waiting on the screen."
									: `${waiting} notes are waiting on the screen.`}
							</p>
						) : null}
					</>
				) : view.listed && refused.length === 0 ? (
					<p className="dk-narr">
						A blank room. Add a desk and I&rsquo;ll show you who&rsquo;s where.
					</p>
				) : null}
			</div>
			{strip}
		</div>
	);
}
