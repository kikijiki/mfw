import {
	createContext,
	createElement,
	type ReactNode,
	useCallback,
	useContext,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { NavToken } from "../lead/screenTurn";
import {
	becamePhone,
	type LeanChoice,
	PHONE_MAX,
	parseLeanChoice,
	readLeanChoice,
	resolveLean,
	sheetOnBecomingPhone,
	toggleLean,
	writeLeanChoice,
} from "./layout";
import { endLayoutBoot } from "./layoutBoot";
import type { ScreenKind } from "./screen";
import {
	clearLeadFraction,
	LEAD_WIDTH_KEY,
	leadWidth,
	parseLeadFraction,
	readLeadFraction,
	splitLimits,
} from "./split";
import { sizingActions } from "./splitPress";

/** The divider's state: the conversation's width while sitting back (leaning in is its own 300px preset). */
export interface DeskSplit {
	/** Can the divider move at all, in this window? */
	enabled: boolean;
	min: number;
	max: number;
	/** The width while sitting back, px: the owner's share of the window, or the default. */
	sitting: number;
	/** The shell draws `sitting` itself (after mount, where the divider can move); otherwise the stylesheet does. */
	applied: boolean;
	/** The one moment a change of width eases: leaning in or out, and a reset. */
	ease: boolean;
	/** A drag changed the width for the first time: that is the owner sitting back. */
	startResize: () => void;
	/** Keep this width, as a share of the window it was drawn in (today's unless a drag says otherwise). Sizing the panes is a manual choice: leaning in turns off, and stays off. */
	resizeTo: (px: number, windowWidth?: number) => void;
	/** Back to the default width. */
	reset: () => void;
}

/** How long the easing is on for: its 120ms (shell.css) and a margin. */
const EASE_MS = 200;

export interface DeskLayout {
	/** Is the conversation a narrow rail right now? */
	lean: boolean;
	/** What the owner chose; `auto` until they do. */
	choice: LeanChoice;
	/** The owner presses lean: a manual choice, kept through screen changes. */
	toggleLean: () => void;
	setLean: (choice: "in" | "out") => void;
	/** Phone layout: the screen is a sheet over the conversation. */
	phone: boolean;
	sheetOpen: boolean;
	setSheetOpen: (open: boolean) => void;
	/** The move that must not open the phone's sheet (`sheetOpensOnMove`): say where it goes before making it. */
	quiet: NavToken;
	split: DeskSplit;
}

/** The shell takes focus and the pointer away from a conversation the sheet covers (`inert`); this is how long it takes to give them back. */
const UNCOVER_MS = 60;

/**
 * Something asks for the lead's input (the `i` key, "Tell me").
 * Under the phone's open sheet it cannot take focus: the sheet comes down
 * first.
 */
export function goToTalk(
	layout: Pick<DeskLayout, "phone" | "sheetOpen" | "setSheetOpen">,
	focus: () => void = () => document.getElementById("dk-lead-input")?.focus(),
): void {
	if (layout.phone && layout.sheetOpen) {
		layout.setSheetOpen(false);
		setTimeout(focus, UNCOVER_MS);
	} else focus();
}

/** Is the owner in the middle of a message to the lead? */
function typingToLead(): boolean {
	const el = document.activeElement;
	return el instanceof HTMLTextAreaElement && el.id === "dk-lead-input"
		? el.value !== ""
		: false;
}

const LeanContext = createContext<DeskLayout | null>(null);

function storage(): Storage | null {
	try {
		return typeof window === "undefined" ? null : window.localStorage;
	} catch {
		return null;
	}
}

/**
 * The shell's layout store. State is per device (localStorage), and the screen
 * kind only feeds the AUTOMATIC rule: the manual choice is held here, outside
 * any screen, which is what keeps it sticky across tab changes.
 */
export function useDeskLayoutState(
	kind: ScreenKind,
	initialSheetOpen: boolean,
): DeskLayout {
	// SSR-safe defaults, corrected on mount (storage and width cannot be read in render).
	const [choice, setChoice] = useState<LeanChoice>("auto");
	const [width, setWidth] = useState(1920);
	const [sheetOpen, setSheetOpen] = useState(initialSheetOpen);
	const [quiet] = useState(() => new NavToken());
	const [fraction, setFraction] = useState<number | null>(null);
	const [mounted, setMounted] = useState(false);
	const [ease, setEase] = useState(false);
	const easing = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

	useEffect(() => {
		setChoice(readLeanChoice(storage()));
		setFraction(readLeadFraction(storage()));
		setWidth(window.innerWidth);
		setMounted(true);
		const onResize = () => setWidth(window.innerWidth);
		// Another tab changed the choice: follow it.
		const onStorage = (e: StorageEvent) => {
			if (e.key === "mfw:desk:lean") setChoice(parseLeanChoice(e.newValue));
			if (e.key === LEAD_WIDTH_KEY) setFraction(parseLeadFraction(e.newValue));
		};
		window.addEventListener("resize", onResize);
		window.addEventListener("storage", onStorage);
		return () => {
			window.removeEventListener("resize", onResize);
			window.removeEventListener("storage", onStorage);
		};
	}, []);

	// The boot script's layout stands until this state is on the page: from here the shell draws it.
	useEffect(() => {
		if (mounted) endLayoutBoot(document.documentElement);
	}, [mounted]);

	const lean = resolveLean({ choice, kind, width });
	const phone = width <= PHONE_MAX;
	// The window becoming a phone's: the open screen comes along as the sheet. Back on a desktop it is docked again, whatever the sheet was.
	const wasPhone = useRef<boolean | null>(null);
	useEffect(() => {
		if (!mounted) return;
		const was = wasPhone.current;
		wasPhone.current = phone;
		if (!becamePhone(was, phone)) return;
		setSheetOpen(sheetOnBecomingPhone({ kind, typing: typingToLead() }));
	}, [mounted, phone, kind]);
	const keep = useCallback((next: "in" | "out") => {
		setChoice(next);
		writeLeanChoice(storage(), next);
	}, []);
	// Switched on in the same render as the width it eases, and off again after: nothing else moves smoothly (the first paint, a window resize, a drag).
	const easeNow = useCallback(() => {
		setEase(true);
		clearTimeout(easing.current);
		easing.current = setTimeout(() => setEase(false), EASE_MS);
	}, []);
	useEffect(() => () => clearTimeout(easing.current), []);
	const set = useCallback(
		(next: "in" | "out") => {
			easeNow();
			keep(next);
		},
		[easeNow, keep],
	);
	const toggle = useCallback(
		() => set(toggleLean(lean) as "in" | "out"),
		[set, lean],
	);

	const { startResize, resizeTo } = useMemo(
		() =>
			sizingActions({
				stopEasing: () => {
					clearTimeout(easing.current);
					setEase(false);
				},
				keepLean: keep,
				setFraction,
				storage,
				windowWidth: () => window.innerWidth,
			}),
		[keep],
	);
	const reset = useCallback(() => {
		easeNow();
		setFraction(null);
		clearLeadFraction(storage());
		if (lean) keep("out");
	}, [easeNow, keep, lean]);

	const split = useMemo((): DeskSplit => {
		const limits = splitLimits(width);
		return {
			...limits,
			sitting: leadWidth(fraction, width),
			applied: mounted && limits.enabled,
			ease,
			startResize,
			resizeTo,
			reset,
		};
	}, [width, fraction, mounted, ease, startResize, resizeTo, reset]);

	return useMemo(
		() => ({
			lean,
			choice,
			toggleLean: toggle,
			setLean: set,
			phone,
			sheetOpen,
			setSheetOpen,
			quiet,
			split,
		}),
		[lean, choice, toggle, set, phone, sheetOpen, quiet, split],
	);
}

export function DeskLayoutProvider({
	value,
	children,
}: {
	value: DeskLayout;
	children: ReactNode;
}) {
	return createElement(LeanContext.Provider, { value }, children);
}

/** The shell's layout. Screens read it; they never manage layout themselves. */
export function useDeskLayout(): DeskLayout {
	const layout = useContext(LeanContext);
	if (!layout) throw new Error("useDeskLayout must be used inside <DeskShell>");
	return layout;
}
