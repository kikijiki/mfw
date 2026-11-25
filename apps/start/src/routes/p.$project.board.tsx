import { createFileRoute } from "@tanstack/react-router";

/**
 * The board. Filters and the selected node are URL state that `screenOf` reads; the root renders DeskShell with this screen.
 * The route has no component: the root keeps one DeskShell mounted and
 * derives the screen from the URL, so moving between screens never remounts
 * the shell (and its single live subscription).
 */
export const Route = createFileRoute("/p/$project/board")({});
