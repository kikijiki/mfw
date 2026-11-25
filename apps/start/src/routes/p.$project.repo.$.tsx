import { createFileRoute } from "@tanstack/react-router";

/**
 * The repo. One splat route so branch names keep their slashes and compare can say `a...b`; `screenOf` keeps the splat and the filters.
 * The route has no component: the root keeps one DeskShell mounted and
 * derives the screen from the URL, so moving between screens never remounts
 * the shell (and its single live subscription).
 */
export const Route = createFileRoute("/p/$project/repo/$")({});
