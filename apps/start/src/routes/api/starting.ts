import { createFileRoute } from "@tanstack/react-router";
import { requireSession } from "~/server/auth-guard";
import { startingSeen } from "~/server/orchestrator";
import { startingAnswer } from "~/server/startup";

/**
 * Where the start is, for the starting screen: it names the projects and why
 * one did not open, so it needs the session and its request key like any read.
 */
export const Route = createFileRoute("/api/starting")({
	server: {
		handlers: {
			GET: async ({ request }) => {
				const refused = await requireSession(request);
				if (refused) return refused;
				const view = await startingSeen();
				// It may have waited: its caller may meanwhile have been signed out.
				return (await requireSession(request)) ?? startingAnswer(view);
			},
		},
	},
});
