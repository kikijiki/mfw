import { createFileRoute } from "@tanstack/react-router";

/**
 * Capacity, host resources. The root renders DeskShell with this screen.
 * The route has no component: the root keeps one DeskShell mounted and
 * derives the screen from the URL, so moving between screens never remounts
 * the shell (and its single live subscription).
 */
export const Route = createFileRoute("/fleet/resources")({});
