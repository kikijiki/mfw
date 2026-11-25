import { createFileRoute } from "@tanstack/react-router";

/**
 * Docs. The splat is `<source>/<key...>`; `q` is the search text. Both are read by `screenOf`.
 * The route has no component: the root keeps one DeskShell mounted and
 * derives the screen from the URL, so moving between screens never remounts
 * the shell (and its single live subscription).
 */
export const Route = createFileRoute("/p/$project/docs/$")({});
