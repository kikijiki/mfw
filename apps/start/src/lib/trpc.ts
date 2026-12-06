import type { AppRouter } from "@mfw/api";
import { isPlainSentence } from "@mfw/daemon/lead/plain-errors";
import { MutationCache, QueryClient } from "@tanstack/react-query";
import {
	createTRPCClient,
	httpBatchLink,
	httpLink,
	httpSubscriptionLink,
	loggerLink,
	splitLink,
	type TRPCClientErrorLike,
	type TRPCLink,
} from "@trpc/client";
import type { inferRouterInputs, inferRouterOutputs } from "@trpc/server";
import { observable } from "@trpc/server/observable";
import {
	createTRPCContext,
	type TRPCOptionsProxy,
} from "@trpc/tanstack-react-query";
import SuperJSON from "superjson";

import { authedFetch } from "./auth-client";
import { makeFetchEventSource } from "./fetch-event-source";
import { HUB_LET_GO } from "./live-hub";
import { isOverBudget } from "./over-budget";
import { cleanDisplayFields } from "./shownData";
import { startingLink } from "./starting";
import { reportStreamUnauthorized } from "./stream-auth";
import { humanizeError, toastBus } from "./toast";

/**
 * Origin + mount prefix for the HTTP links. `BASE_URL` is Vite's slash-terminated
 * `base`; the server route (`routes/api/trpc.$.ts`) strips this same prefix.
 */
export function trpcEndpoint(): string {
	const prefix = import.meta.env.BASE_URL.replace(/\/+$/, "");
	const origin =
		typeof window !== "undefined"
			? window.location.origin
			: `http://localhost:${process.env.PORT ?? "7777"}`;
	return `${origin}${prefix}/api/trpc`;
}

/**
 * The stream's `fetch`: a 401/403 on it means the credential is gone (the
 * server ends a revoked stream and then refuses its redial), which the live
 * hub reports as "signed out" instead of redialing.
 */
const streamFetch: typeof fetch = Object.assign(
	async (input: RequestInfo | URL, init?: RequestInit) => {
		const res = await authedFetch(input, init);
		if (res.status === 401 || res.status === 403) reportStreamUnauthorized();
		return res;
	},
	{ preconnect: fetch.preconnect },
);

/** The refusals a screen shows in place, by transport code. */
const REFUSAL_CODES: ReadonlySet<string> = new Set([
	"BAD_REQUEST",
	"NOT_FOUND",
	"CONFLICT",
]);

/**
 * Whether the logger prints this to the console: every failure, except a typed
 * refusal in one of the host's own sentences, which is an answer to the owner
 * and not a fault, and the topic call the live hub aborted itself. That last one
 * takes both: the call's signal carries the hub's own reason, and what failed is
 * the abort.
 */
export function logsResult(op: {
	direction: "up" | "down";
	result?: unknown;
	signal?: AbortSignal | null;
}): boolean {
	if (op.direction !== "down" || !(op.result instanceof Error)) return false;
	if (
		op.signal?.reason === HUB_LET_GO &&
		(op.result.cause as { name?: unknown } | undefined)?.name === "AbortError"
	)
		return false;
	const code = (op.result as { data?: { code?: unknown } }).data?.code;
	return !(
		typeof code === "string" &&
		REFUSAL_CODES.has(code) &&
		isPlainSentence(op.result.message)
	);
}

/** Everything the daemon answers or streams, with its display fields cleaned (`shownData.ts`). */
export const displayDataLink: TRPCLink<AppRouter> =
	() =>
	({ op, next }) =>
		observable((observer) =>
			next(op).subscribe({
				next: (value) => observer.next(cleanedResult(value)),
				error: (error) => observer.error(error),
				complete: () => observer.complete(),
			}),
		);

/** The same envelope, with whatever data it carries cleaned. */
function cleanedResult<T extends { result: object }>(value: T): T {
	const result = value.result as { data?: unknown };
	if (result.data === undefined) return value;
	const data = cleanDisplayFields(result.data);
	return data === result.data
		? value
		: { ...value, result: { ...result, data } };
}

/**
 * A batch of queries is one GET with every input in its address, and Home asks
 * about every desk at once: with long names in other scripts (12 characters of
 * address to an emoji, 9 to a Chinese one) that passed the 16 KiB the server
 * takes for a request's line and headers together, which is answered 431. A
 * longer batch is split. Half the server's room, so cookies and headers fit,
 * and within what common proxies take on one line.
 */
const BATCH_URL_MAX = 8000;

/** A query whose input alone would not fit a batch's address: the batch link refuses one, so it goes by itself. */
function tooLongToBatch(op: { type: string; input: unknown }): boolean {
	if (op.type !== "query" || op.input === undefined) return false;
	const sent = JSON.stringify({ 0: SuperJSON.serialize(op.input) });
	// the rest of the address: the host, the procedure's name and `?batch=1&input=`
	return encodeURIComponent(sent).length > BATCH_URL_MAX - 500;
}

/** Subscriptions are SSE and cannot use the batch link, so `splitLink` routes by operation type. */
export function makeTRPCClient() {
	const url = trpcEndpoint();
	return createTRPCClient<AppRouter>({
		links: [
			loggerLink({
				enabled: (op) => logsResult(op),
			}),
			displayDataLink,
			startingLink,
			splitLink({
				condition: (op) => op.type === "subscription",
				true: httpSubscriptionLink({
					transformer: SuperJSON,
					url,
					// Native EventSource cannot send the request key header.
					EventSource: makeFetchEventSource(streamFetch),
				}),
				// The live hub aborts its topic call when it closes the stream; a
				// batched request is only aborted once every call in it is, so
				// that one call goes alone.
				false: splitLink({
					condition: (op) => op.path === "live.subscribe" || tooLongToBatch(op),
					true: httpLink({
						transformer: SuperJSON,
						url,
						fetch: authedFetch,
					}),
					false: httpBatchLink({
						transformer: SuperJSON,
						url,
						fetch: authedFetch,
						maxURLLength: BATCH_URL_MAX,
					}),
				}),
			}),
		],
	});
}

export const { TRPCProvider, useTRPC, useTRPCClient } =
	createTRPCContext<AppRouter>();

/** The options proxy type, for modules that take `trpc` as a parameter. */
export type TRPCProxy = TRPCOptionsProxy<AppRouter>;
export type RouterInputs = inferRouterInputs<AppRouter>;
export type RouterOutputs = inferRouterOutputs<AppRouter>;
export type TRPCError = TRPCClientErrorLike<AppRouter>;

/** Subscription procedures return an async iterable; screens want the element. */
export type YieldOf<T> = T extends AsyncIterable<infer U> ? U : never;

export interface QueryClientOptions {
	/** Overrides the default error toast. Route errors elsewhere; do not silence them. */
	onMutationError?: (error: unknown, label: string | undefined) => void;
}

/**
 * Long `staleTime` and no focus refetch: the live channel (lib/live.ts) keeps
 * the cache fresh. Failed mutations always toast; opt out with
 * `meta: { toast: false }`, label with `meta: { label: "Approve" }`.
 */
export function makeQueryClient(opts: QueryClientOptions = {}): QueryClient {
	return new QueryClient({
		mutationCache: new MutationCache({
			onError: (error, _vars, _ctx, mutation) => {
				const meta = mutation.options.meta as
					| { toast?: boolean; label?: string; asksOverBudget?: boolean }
					| undefined;
				if (meta?.toast === false) return;
				// Not a failure: the button asks "Run anyway?" (`OverBudgetConfirm`).
				if (meta?.asksOverBudget && isOverBudget(error)) return;
				if (opts.onMutationError) {
					opts.onMutationError(error, meta?.label);
					return;
				}
				toastBus.push({
					tone: "error",
					title: meta?.label ? `${meta.label} failed` : "Action failed",
					description: humanizeError(error),
					// Errors never auto-dismiss.
					duration: 0,
				});
			},
		}),
		defaultOptions: {
			queries: {
				staleTime: 30_000,
				retry: 1,
				refetchOnWindowFocus: false,
				refetchOnReconnect: true,
			},
			// SuperJSON on both ends of SSR hydration.
			dehydrate: { serializeData: SuperJSON.serialize },
			hydrate: { deserializeData: SuperJSON.deserialize },
		},
	});
}
