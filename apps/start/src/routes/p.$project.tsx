import { createFileRoute, notFound } from "@tanstack/react-router";
import { deskExists } from "~/lib/desk-exists";

/**
 * A desk. Layout only: the root renders DeskShell for every `/p/$project/*` URL.
 * The route has no component: the root keeps one DeskShell mounted and
 * derives the screen from the URL, so moving between screens never remounts
 * the shell (and its single live subscription). A name with no desk makes the
 * document a 404; the shell then says there is no such desk.
 */
export const Route = createFileRoute("/p/$project")({
	beforeLoad: async ({ params }) => {
		if (!(await deskExists(params.project))) throw notFound();
	},
});
