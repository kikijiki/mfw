import { createFileRoute } from "@tanstack/react-router";

/**
 * A node by ref (`task:ID`, `run:ID`, `group:ID`, `decision:N`, `brain`). `screenOf` opens the screen of what the ref names; an invalid ref is the not-found screen.
 * The route has no component: the root keeps one DeskShell mounted and
 * derives the screen from the URL, so moving between screens never remounts
 * the shell (and its single live subscription).
 */
export const Route = createFileRoute("/p/$project/n/$ref")({});
