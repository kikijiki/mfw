/// <reference types="vite/client" />

import type { AppRouter } from "@mfw/api";
import type { QueryClient } from "@tanstack/react-query";
import { QueryClientProvider, useQueryClient } from "@tanstack/react-query";
import {
	createRootRouteWithContext,
	HeadContent,
	Outlet,
	Scripts,
	useRouter,
	useRouterState,
} from "@tanstack/react-router";
import type { TRPCOptionsProxy } from "@trpc/tanstack-react-query";
import type * as React from "react";
import { useRef, useState } from "react";

import { DeskShell } from "~/desk/shell/DeskShell";
import { StartingGate } from "~/desk/shell/StartingGate";
import { startingTab } from "~/desk/shell/StartingScreen";
import { scaffoldEnabled } from "~/desk/shell/scaffold-flag";
import { isCatalogPath, placeOf } from "~/desk/shell/screen";
import { BootScript } from "~/desk/ui/BootScript";
import { Catalog } from "~/desk/ui/Catalog";
import { useGo } from "~/lib/nav";
import { pageServedWhileStarting } from "~/lib/page-starting";
import { makeQueryClient, makeTRPCClient, TRPCProvider } from "~/lib/trpc";
import appCss from "~/styles.css?url";

/** Mount prefix, no trailing slash. `public/` files live at `${BASE}/...`; the icon is linked explicitly because `/favicon.ico` hits the origin root, which is not routed here under `tailscale serve`. */
const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

export const Route = createRootRouteWithContext<{
	queryClient: QueryClient;
	trpc: TRPCOptionsProxy<AppRouter>;
}>()({
	head: ({ loaderData }) => ({
		meta: [
			{ charSet: "utf-8" },
			{
				name: "viewport",
				content:
					"width=device-width, initial-scale=1, interactive-widget=resizes-content",
			},
			// No desk names the tab of a page served while starting.
			...(loaderData?.starting ? [{ title: startingTab(false) }] : []),
		],
		links: [
			{ rel: "stylesheet", href: appCss },
			{ rel: "icon", href: `${BASE}/icon.svg`, type: "image/svg+xml" },
		],
		title: "mfw",
	}),
	// Asked of the server's render once; a page keeps what it was served with.
	loader: async () => ({ starting: await pageServedWhileStarting() }),
	staleTime: Number.POSITIVE_INFINITY,
	component: RootComponent,
});

function RootComponent() {
	return (
		<RootDocument>
			<AppProviders />
		</RootDocument>
	);
}

/** One tRPC + QueryClient pair per session, created in state, not at module scope (the server would share a cache across requests). */
function AppProviders() {
	const [clients] = useState(() => ({
		queryClient: makeQueryClient(),
		trpcClient: makeTRPCClient(),
	}));
	return (
		<QueryClientProvider client={clients.queryClient}>
			<TRPCProvider
				trpcClient={clients.trpcClient}
				queryClient={clients.queryClient}
			>
				<Shell />
			</TRPCProvider>
		</QueryClientProvider>
	);
}

/** The router's own history position, for the screen's back and forward. */
function useScreenHistory() {
	const router = useRouter();
	const index = useRouterState({
		select: (s) =>
			(s.location.state as { __TSR_index?: number } | undefined)?.__TSR_index ??
			0,
	});
	const furthest = useRef(index);
	if (index > furthest.current) furthest.current = index;
	const nav =
		typeof window === "undefined"
			? undefined
			: (window as { navigation?: { canGoForward?: boolean } }).navigation;
	return {
		index,
		go: (delta: number) => router.history.go(delta),
		canBack: index > 0,
		// Chromium knows; elsewhere, "we have been further than here".
		canForward: nav?.canGoForward ?? index < furthest.current,
		back: () => router.history.back(),
		forward: () => router.history.forward(),
	};
}

/**
 * Every page but sign-in is the desk. The screen on it comes from the URL
 * (`placeOf`), so the routes themselves render nothing: the one DeskShell
 * stays mounted while the owner moves between screens, which is what keeps
 * its single live subscription and its layout state alive.
 */
function Shell() {
	const pathname = useRouterState({ select: (s) => s.location.pathname });
	const search = useRouterState({ select: (s) => s.location.search });
	const go = useGo();
	const history = useScreenHistory();
	const queryClient = useQueryClient();
	const served = Route.useLoaderData();
	// For a desk's address the one thing that is not found is the desk (`p.$project.tsx`); an unknown path under it is its own screen, with no desk in its place.
	const notFoundMatch = useRouterState({
		select: (s) =>
			s.matches.some((m) => m.status === "notFound" || m.globalNotFound),
	});

	// The login page stands alone: the desk's queries all need a session.
	if (pathname === "/login" || pathname === `${BASE}/login`) return <Outlet />;
	// The primitives catalog is a page of its own, and exists only while scaffolds do (the catch-all route 404s it otherwise).
	if (isCatalogPath(pathname) && scaffoldEnabled())
		return (
			<div style={{ height: "100dvh", overflow: "auto" }}>
				<Catalog />
			</div>
		);

	return (
		<StartingGate
			initial={served?.starting === true}
			refresh={() => void queryClient.invalidateQueries()}
		>
			<DeskShell
				place={placeOf(pathname, search as Record<string, unknown>)}
				navigate={go}
				history={history}
				serverSaysNoDesk={notFoundMatch}
			/>
		</StartingGate>
	);
}

function RootDocument({ children }: { children: React.ReactNode }) {
	// The CSP nonce for the inline boot script (server render only).
	const nonce = useRouter().options.ssr?.nonce;
	return (
		// `suppressHydrationWarning`: the boot script sets `data-light` on <html>
		// before React hydrates, so the attribute differs from the server markup.
		<html lang="en" suppressHydrationWarning>
			<head>
				{/* Sets `data-light` before first paint; carries the CSP nonce. */}
				<BootScript nonce={nonce} />
				<HeadContent />
			</head>
			{/* `h-dvh`, not `min-h-screen`: a definite height gives scroll regions a measurement instead of scrolling the whole app. `dvh` because mobile browser chrome retracts. */}
			<body className="bg-background text-foreground h-dvh overflow-hidden">
				{children}
				<Scripts />
			</body>
		</html>
	);
}
