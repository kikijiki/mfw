import type { StartingView } from "@mfw/daemon/boot-progress";
import { type ReactNode, useEffect, useRef, useState } from "react";
import {
	onStillStarting,
	readStarting,
	tellServerBack,
	watchStarting,
} from "../../lib/starting";
import { OpenDeskStart, StartingScreen, startingTab } from "./StartingScreen";

/**
 * The desk, or the starting screen while the server is still starting.
 *
 * A page served during a start mounts no desk, so nothing is asked of an engine
 * that is not there, and it is loaded afresh once there is one. A desk that was
 * already open when the server restarted is someone's work: nothing is laid over
 * it, made inert or given the keyboard. It is only told where the start stands,
 * or that the server stopped answering, and dials again once the start is over,
 * as it does when a refused call finds the start already over.
 */
export function StartingGate({
	initial,
	refresh,
	timing,
	children,
}: {
	/** The server rendered this page while starting. */
	initial: boolean;
	/** Reads everything again, for a desk that stayed open across a start. */
	refresh?: () => void;
	/** How often it asks and how long it waits, when not the usual (tests). */
	timing?: { everyMs: number; timeoutMs: number };
	children: ReactNode;
}) {
	const [waiting, setWaiting] = useState<"page" | "desk" | null>(
		initial ? "page" : null,
	);
	const [view, setView] = useState<StartingView | null>(null);
	const [gone, setGone] = useState(false);
	const read = useRef(refresh);
	read.current = refresh;
	const pace = useRef(timing);
	useEffect(() => onStillStarting(() => setWaiting((w) => w ?? "desk")), []);
	useEffect(() => {
		if (!waiting) return;
		return watchStarting({
			...pace.current,
			read: readStarting,
			seen: (next) => {
				setView(next);
				setGone(false);
			},
			lost: () => setGone(true),
			ready: () => {
				if (waiting === "page") return window.location.reload();
				setView(null);
				setGone(false);
				setWaiting(null);
				// It has answered: the desk need not sit out its redial backoff.
				tellServerBack();
				read.current?.();
			},
		});
	}, [waiting]);
	// A page of its own names the tab; an open desk goes on naming it itself.
	useEffect(() => {
		if (waiting === "page") document.title = startingTab(gone);
	}, [waiting, gone]);
	if (waiting === "page") return <StartingScreen view={view} gone={gone} />;
	const open =
		waiting === "desk" && (view !== null || gone) ? { view, gone } : null;
	return <OpenDeskStart value={open}>{children}</OpenDeskStart>;
}
