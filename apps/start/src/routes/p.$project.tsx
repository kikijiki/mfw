import { createFileRoute } from "@tanstack/react-router";

/**
 * A desk. Layout only: the root renders DeskShell for every `/p/$project/*` URL.
 * The route has no component: the root keeps one DeskShell mounted and
 * derives the screen from the URL, so moving between screens never remounts
 * the shell (and its single live subscription).
 */
export const Route = createFileRoute("/p/$project")({});
