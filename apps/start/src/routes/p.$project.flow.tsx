import { createFileRoute } from "@tanstack/react-router";

/**
 * The timeline. Filter, window, right edge and selection are URL state that `screenOf` reads.
 * The route has no component: the root keeps one DeskShell mounted and
 * derives the screen from the URL, so moving between screens never remounts
 * the shell (and its single live subscription).
 */
export const Route = createFileRoute("/p/$project/flow")({});
