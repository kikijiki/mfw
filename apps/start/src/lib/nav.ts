import { useRouter } from "@tanstack/react-router";
import { useCallback, useEffect, useState } from "react";

import { scaffoldPath } from "../desk/shell/scaffold-links";
import { hrefOf, screenOf } from "../desk/shell/screen";
import { withBase } from "../routes";

/**
 * Navigate by built path string (from the `href` helpers in `routes.tsx`).
 * Uses `router.history` because the typed `to` overload needs a cast per call site.
 */
export function useGo(): (to: string, opts?: { replace?: boolean }) => void {
	const router = useRouter();
	return useCallback(
		(to: string, opts?: { replace?: boolean }) => {
			// An old page's own links keep the owner inside the desk while scaffolds are on.
			const href = withBase(scaffoldPath(to));
			if (opts?.replace) router.history.replace(href);
			else router.history.push(href);
		},
		[router],
	);
}

/** The path that docks a task beside the board that is open at `pathname`, keeping that board's filters. */
export function dockOnBoard(
	project: string,
	pathname: string,
	search: Record<string, unknown>,
	taskId: string,
): string {
	const here = screenOf(pathname, search);
	const kept = here.kind === "board" ? here.search : {};
	return hrefOf(
		{
			kind: "board",
			search: { ...kept, node: `task:${taskId}`, tab: undefined },
		},
		project,
	);
}

/**
 * Open a task from the board. Where the inspector docks beside the board
 * (>= 1280px, `DOCK_BREAKPOINTS.right`) it is `?node=task:ID` on the board,
 * keeping the board's filters and scroll; narrower it is the flat
 * `/p/$project/tasks/$taskId` page, full width.
 */
export function useOpenTaskFromBoard(
	project: string,
): (taskId: string) => void {
	const router = useRouter();
	// Through `useGo`, so a board shown as the old view stays the old view.
	const go = useGo();
	return useCallback(
		(taskId: string) => {
			const docked =
				typeof window !== "undefined" &&
				window.matchMedia("(min-width: 1280px)").matches;
			if (docked) {
				const { pathname, search } = router.state.location;
				go(
					dockOnBoard(
						project,
						pathname,
						search as Record<string, unknown>,
						taskId,
					),
				);
				return;
			}
			void router.navigate({
				to: "/p/$project/tasks/$taskId",
				params: { project, taskId },
			});
		},
		[router, go, project],
	);
}

/** A media query as React state, driven by the `matchMedia` change event. */
export function useMediaQuery(query: string): boolean {
	const [matches, setMatches] = useState(false);
	useEffect(() => {
		const mq = window.matchMedia(query);
		setMatches(mq.matches);
		const onChange = (e: MediaQueryListEvent) => setMatches(e.matches);
		mq.addEventListener("change", onChange);
		return () => mq.removeEventListener("change", onChange);
	}, [query]);
	return matches;
}

/** ≥1000px: the width below which side-by-side diffs stop being readable. */
export function useWideViewport(): boolean {
	return useMediaQuery("(min-width: 1000px)");
}
