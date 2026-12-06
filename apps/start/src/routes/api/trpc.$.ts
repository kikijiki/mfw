import { createFileRoute } from "@tanstack/react-router";
import { guard, serverAuth } from "~/server/auth-guard";
import {
	getOrchestrator,
	startingNow,
	startPending,
} from "~/server/orchestrator";
import { serveTrpc } from "~/server/trpc-handler";

/**
 * The tRPC mount. `endpoint` must carry the build-time base path (tRPC strips
 * it from the pathname to find the procedure), so it is derived from `BASE_URL`.
 */
const endpoint = `${import.meta.env.BASE_URL}api/trpc`.replace(/\/{2,}/g, "/");

const handler = async (req: Request) =>
	serveTrpc(req, await guard(req, { api: true, bearer: true }), {
		auth: await serverAuth(),
		endpoint,
		orchestrator: getOrchestrator,
		starting: startingNow,
		held: startPending,
		// Not charged against a token's rate twice.
		again: () => guard(req, { api: true, bearer: true, chargeRate: false }),
	});

export const Route = createFileRoute("/api/trpc/$")({
	server: {
		handlers: {
			GET: ({ request }) => handler(request),
			POST: ({ request }) => handler(request),
		},
	},
});
