import { createFileRoute } from "@tanstack/react-router";

/**
 * Home. The root renders DeskShell with Home on the screen: every desk at a glance (`placeOf`, desk/shell/screen.ts).
 * The route has no component: the root keeps one DeskShell mounted and
 * derives the screen from the URL, so moving between screens never remounts
 * the shell (and its single live subscription).
 */
export const Route = createFileRoute("/")({});
