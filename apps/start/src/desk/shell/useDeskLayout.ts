import {
	createContext,
	createElement,
	type ReactNode,
	useCallback,
	useContext,
	useEffect,
	useMemo,
	useState,
} from "react";
import {
	type LeanChoice,
	PHONE_MAX,
	parseLeanChoice,
	readLeanChoice,
	resolveLean,
	toggleLean,
	writeLeanChoice,
} from "./layout";
import type { ScreenKind } from "./screen";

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

	useEffect(() => {
		setChoice(readLeanChoice(storage()));
		setWidth(window.innerWidth);
		const onResize = () => setWidth(window.innerWidth);
		// Another tab changed the choice: follow it.
		const onStorage = (e: StorageEvent) => {
			if (e.key === "mfw:desk:lean") setChoice(parseLeanChoice(e.newValue));
		};
		window.addEventListener("resize", onResize);
		window.addEventListener("storage", onStorage);
		return () => {
			window.removeEventListener("resize", onResize);
			window.removeEventListener("storage", onStorage);
		};
	}, []);

	const lean = resolveLean({ choice, kind, width });
	const set = useCallback((next: "in" | "out") => {
		setChoice(next);
		writeLeanChoice(storage(), next);
	}, []);
	const toggle = useCallback(
		() => set(toggleLean(lean) as "in" | "out"),
		[set, lean],
	);

	return useMemo(
		() => ({
			lean,
			choice,
			toggleLean: toggle,
			setLean: set,
			phone: width <= PHONE_MAX,
			sheetOpen,
			setSheetOpen,
		}),
		[lean, choice, toggle, set, width, sheetOpen],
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
