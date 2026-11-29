import { QueryClient } from "@tanstack/react-query";
import { createRouter } from "@tanstack/react-router";
import { setupRouterSsrQueryIntegration } from "@tanstack/react-router-ssr-query";
import { createServerOnlyFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import { createTRPCOptionsProxy } from "@trpc/tanstack-react-query";
import SuperJSON from "superjson";
import { keepUrlEncoding } from "~/lib/canonical-href";
import "~/lib/csp-safe";
import { makeTRPCClient, TRPCProvider } from "~/lib/trpc";
import { loadRenderedOldView } from "./desk/shell/OldView";
import {
	scaffoldEnabled,
	scaffoldRequestedByEnv,
	setScaffoldFromServer,
} from "./desk/shell/scaffold-flag";
import { routeTree } from "./routeTree.gen";
import { nonceFor } from "./server/security-headers";

/**
 * The CSP nonce the request middleware (`src/start.ts`) put in the request
 * context. The router stamps it on the inline scripts it emits. Server only:
 * the browser has no nonce to give (it never sees the attribute) and needs
 * none, since it only runs scripts that were already admitted.
 */
const requestNonce = createServerOnlyFn((): string | undefined =>
	nonceFor(getRequest()),
);

/** The server's `MFW_UI_SCAFFOLD`. Server only: a browser takes the server's answer from the dehydrated state. */
const scaffoldFromEnv = createServerOnlyFn((): boolean =>
	scaffoldRequestedByEnv(process.env),
);

export function getRouter() {
	if (import.meta.env.SSR) setScaffoldFromServer(scaffoldFromEnv());
	const queryClient = new QueryClient({
		defaultOptions: {
			dehydrate: { serializeData: SuperJSON.serialize },
			hydrate: { deserializeData: SuperJSON.deserialize },
		},
	});
	const trpcClient = makeTRPCClient();
	const trpc = createTRPCOptionsProxy({ client: trpcClient, queryClient });

	const router = createRouter({
		routeTree,
		context: { queryClient, trpc },
		defaultPreload: "intent",
		ssr: { nonce: import.meta.env.SSR ? requestNonce() : undefined },
		// Whether `/_scaffold/...` exists is decided by the server's environment; the browser repeats it.
		dehydrate: () => ({ scaffold: scaffoldEnabled() }),
		// Awaited before React takes the server's page over.
		hydrate: async (data: { scaffold?: boolean } | undefined) => {
			setScaffoldFromServer(data?.scaffold === true);
			await loadRenderedOldView(document);
		},
		Wrap: (props) => (
			<TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
				{props.children}
			</TRPCProvider>
		),
	});
	// Or an address with `"`, `<` or `{` in it redirects for ever.
	keepUrlEncoding(router);
	setupRouterSsrQueryIntegration({ router, queryClient });
	return router;
}

declare module "@tanstack/react-router" {
	interface Register {
		router: ReturnType<typeof getRouter>;
	}
}
