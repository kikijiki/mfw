import { createFileRoute } from "@tanstack/react-router";

/**
 * An agent's run. `q` keeps a transcript search and `entry` deep-links one entry.
 * The route has no component: the root keeps one DeskShell mounted and
 * derives the screen from the URL, so moving between screens never remounts
 * the shell (and its single live subscription).
 */
export const Route = createFileRoute("/p/$project/runs/$runId")({});
