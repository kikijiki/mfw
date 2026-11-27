import { parseAboutRef } from "@mfw/core/node-ref";
import {
	type ReactNode,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { NO_POINTING, type Pointing, PointingContext } from "../plan/pointing";
import { linkTo } from "../shell/scaffold-links";
import type { Place } from "../shell/screen";
import { useDeskLayout } from "../shell/useDeskLayout";
import { titleOfTurn, turnWords } from "./aboutLabel";
import { chatRows } from "./chatRows";
import {
	answerRefs,
	NavToken,
	screenOfRef,
	screenShows,
	TURN_START,
	type TurnState,
	turnStep,
	turnTarget,
} from "./screenTurn";
import { addTurn, seeTurns } from "./turnStore";
import { useChatThread } from "./useChat";
import { useTitles } from "./useTitles";

/**
 * The one place the plan and the conversation meet (LEAD-PLAN 3.7 and 0.2),
 * mounted by the shell above both sides:
 *
 *  - the about-chip's ref, set by "Ask about this" anywhere and cleared by the
 *    input;
 *  - the hover, the sketch and the opened-phrase requests the two sides share;
 *  - the screen-turn rule: when a NEW answer is about exactly one thing that is
 *    not on the screen, the screen turns to it (`screenTurn.ts` decides), the
 *    thread says so in the host's words with the way back, and the URL changes
 *    through the desk router like any other move. The owner's own navigation is
 *    anything but the arrival at the address the turn itself asked for
 *    (`NavToken`, no time window);
 *  - on a phone a turn does not open the sheet over the conversation: the
 *    thread and the 54px strip say what happened, with "Open it". With the
 *    sheet already open nothing turns under the owner's eyes.
 *
 * Answers already in the thread when the desk opened are never turned for.
 */

/** The owner is mid-sentence: a text field has focus and something typed in it. */
export function ownerIsTyping(doc: Document = document): boolean {
	const el = doc.activeElement;
	if (!el) return false;
	if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement)
		return el.value.trim() !== "";
	return el instanceof HTMLElement && el.isContentEditable;
}

/** A peek, a sheet or a dialog is open over the screen. */
export function dialogOpen(doc: Document = document): boolean {
	return doc.querySelector('[role="dialog"], [aria-modal="true"]') !== null;
}

function inMeeting(): boolean {
	try {
		return new URLSearchParams(window.location.search).get("meeting") === "1";
	} catch {
		return false;
	}
}

export function PointingProvider({
	project,
	place,
	navigate,
	children,
}: {
	project: string | null;
	place: Place;
	navigate: (to: string) => void;
	children: ReactNode;
}) {
	if (project === null) {
		return (
			<PointingContext.Provider value={NO_POINTING}>
				{children}
			</PointingContext.Provider>
		);
	}
	return (
		<DeskPointing project={project} place={place} navigate={navigate}>
			{children}
		</DeskPointing>
	);
}

function DeskPointing({
	project,
	place,
	navigate,
	children,
}: {
	project: string;
	place: Place;
	navigate: (to: string) => void;
	children: ReactNode;
}) {
	const [about, setAbout] = useState<string | null>(null);
	const [hovered, hover] = useState<string | null>(null);
	const [sketch, setSketch] = useState<Pointing["sketch"]>(null);
	const [focus, setFocus] = useState<Pointing["focus"]>(null);
	const seen = useRef({
		drawn: null as ReadonlySet<string> | null,
		peek: false,
	});
	const counter = useRef(0);
	const titles = useTitles(project);
	const thread = useChatThread(project);

	const placeRef = useRef(place);
	placeRef.current = place;
	const navigateRef = useRef(navigate);
	navigateRef.current = navigate;
	const titlesRef = useRef(titles);
	titlesRef.current = titles;

	// A new desk starts with nothing pointed at.
	// biome-ignore lint/correctness/useExhaustiveDependencies: reset when the desk changes
	useEffect(() => {
		setAbout(null);
		hover(null);
		setSketch(null);
		setFocus(null);
	}, [project]);

	const report = useCallback<Pointing["report"]>((view) => {
		seen.current = view;
	}, []);

	const look = useCallback((ref: string) => {
		counter.current += 1;
		setSketch({ ref, n: counter.current });
	}, []);

	// --- the screen-turn rule ---
	const turn = useRef<TurnState>(TURN_START);
	const mounted = useRef(false);
	const turning = useRef(new NavToken());
	const layout = useDeskLayout();
	const layoutRef = useRef(layout);
	layoutRef.current = layout;
	const here = linkTo(place.screen, place.project);
	const hereRef = useRef(here);
	hereRef.current = here;
	// The owner's own navigation: any change of place the provider did not itself make.
	// biome-ignore lint/correctness/useExhaustiveDependencies: a changed `here` is the trigger
	useEffect(() => {
		if (!mounted.current) {
			mounted.current = true;
			return;
		}
		// The arrival at the address the turn asked for is not the owner's; anything else is.
		if (turning.current.take(here)) return;
		seeTurns(project);
		turn.current = turnStep(turn.current, {
			type: "own-nav",
			at: Date.now(),
		}).state;
	}, [here]);

	// Answers already there when this desk's thread first arrives are history.
	const baseline = useRef<{ project: string; ids: Set<string> } | null>(null);
	useEffect(() => {
		if (baseline.current && baseline.current.project !== project)
			baseline.current = null;
	}, [project]);
	const entries = thread.data?.entries;
	useEffect(() => {
		if (!entries) return;
		const rows = chatRows(entries);
		if (!baseline.current) {
			baseline.current = {
				project,
				ids: new Set(rows.flatMap((r) => (r.answer ? [r.answer.id] : []))),
			};
			return;
		}
		const known = baseline.current.ids;
		for (const row of rows) {
			const a = row.answer;
			if (!a || known.has(a.id)) continue;
			known.add(a.id);
			if (a.source !== "brain") continue;
			const refs = answerRefs(a);
			const target = turnTarget(refs);
			const current = placeRef.current;
			const drawn = seen.current.drawn;
			const step = turnStep(turn.current, {
				type: "answer",
				at: Date.now(),
				id: a.id,
				target,
				screen: current.screen,
				drawn,
				typing: ownerIsTyping(),
				// An open sheet on a phone is the owner reading the screen, like a peek: nothing turns under it, and its line would be hidden.
				peek:
					seen.current.peek ||
					dialogOpen() ||
					(layoutRef.current.phone && layoutRef.current.sheetOpen),
				meeting: inMeeting(),
			});
			turn.current = step.state;
			// Draw the circle on a card the answer is about, when the plan has it up.
			const visible = refs.find((r) => {
				const p = parseAboutRef(r);
				return p?.kind === "task" && drawn?.has(p.id) === true;
			});
			if (step.action?.kind === "turn") {
				const to = linkTo(step.action.to, current.project ?? project);
				const words = turnWords(
					step.action.ref,
					titleOfTurn(step.action.ref, titlesRef.current, a),
				);
				turning.current.expect(to, hereRef.current);
				layoutRef.current.quiet.expect(to, hereRef.current);
				addTurn({
					id: a.id,
					project,
					at: a.at + 1,
					text: words ?? "I put that on the screen.",
					back: linkTo(current.screen, current.project),
					to,
					fresh: layoutRef.current.phone,
				});
				navigateRef.current(to);
				look(step.action.ref);
			} else if (visible) look(visible);
		}
	}, [entries, project, look]);

	const open = useCallback(
		(ref: string) => {
			const current = placeRef.current;
			look(ref);
			// The owner tapped it: on a phone that is asking for the screen, even when it shows the thing already.
			if (layoutRef.current.phone) layoutRef.current.setSheetOpen(true);
			if (screenShows(current.screen, ref, seen.current.drawn)) {
				counter.current += 1;
				setFocus({ ref, n: counter.current, at: Date.now() });
				return;
			}
			const to = screenOfRef(ref);
			if (!to) return;
			counter.current += 1;
			setFocus({ ref, n: counter.current, at: Date.now() });
			navigateRef.current(linkTo(to, current.project ?? project));
		},
		[look, project],
	);

	const ask = useCallback((ref: string) => {
		if (parseAboutRef(ref) === null) return;
		setAbout(ref);
		// The chip and the input are in the conversation: on a phone the sheet comes down before the input takes focus.
		if (layoutRef.current.phone) layoutRef.current.setSheetOpen(false);
		setTimeout(() => document.getElementById("dk-lead-input")?.focus(), 120);
	}, []);

	const value = useMemo<Pointing>(
		() => ({
			ask,
			about,
			clearAbout: () => setAbout(null),
			hovered,
			hover,
			sketch,
			focus,
			open,
			report,
		}),
		[ask, about, hovered, sketch, focus, open, report],
	);
	return (
		<PointingContext.Provider value={value}>
			{children}
		</PointingContext.Provider>
	);
}
