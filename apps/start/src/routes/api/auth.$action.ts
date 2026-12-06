import { createFileRoute } from "@tanstack/react-router";
import { guard, serverAuth } from "~/server/auth-guard";
import { handleAuthAction, ProjectsStillStarting } from "~/server/auth-routes";
import {
	getOrchestrator,
	startingNow,
	startPending,
} from "~/server/orchestrator";
import { startingRefusal } from "~/server/startup";

const attachedProjects = async () => {
	// Signing in never waits for this: only what names a token's project does.
	if (await startingNow()) throw new ProjectsStillStarting();
	return (await getOrchestrator())
		.list()
		.map(({ name, projectRef }) => ({ name, projectRef }));
};

const handler = async (request: Request, action: string) => {
	let guarded = await guard(request, { api: true });
	if (!guarded.ok) return guarded.response;
	// Listing and making tokens waits for the engine; signing in never does.
	if (action === "tokens" && startPending()) {
		await startingNow();
		// It waited: its caller may meanwhile have gone or been signed out.
		if (request.signal.aborted) return startingRefusal();
		guarded = await guard(request, { api: true });
		if (!guarded.ok) return guarded.response;
	}
	return handleAuthAction(
		action,
		request,
		guarded,
		await serverAuth(),
		// Base path and throttle identity: the handler's own defaults.
		undefined,
		undefined,
		attachedProjects,
	);
};

export const Route = createFileRoute("/api/auth/$action")({
	server: {
		handlers: {
			GET: ({ request, params }) => handler(request, params.action),
			POST: ({ request, params }) => handler(request, params.action),
		},
	},
});
