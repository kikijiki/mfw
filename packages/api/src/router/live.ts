import { z } from "zod";
import {
	closeStream,
	KEEPALIVE_MS,
	openStream,
	type StreamFrame,
	streamOf,
	topicSet,
} from "../live-stream.ts";
import { createTRPCRouter, publicProcedure } from "../trpc.ts";

/**
 * The push channel: ONE stream per browser tab (see `live-stream.ts`).
 *
 *   live.stream     opens the stream. First frame is `hello` with the stream id;
 *                   then heartbeats and whatever topics were set.
 *   live.subscribe  sets the topics of the caller's own stream (events of a
 *                   project since a seq, usage, a transcript since an offset).
 *                   The whole set each time: what is not named is dropped.
 *
 * Streams end with their credential in the transport wrapper
 * (`serveTrpc` in the app), whichever topics they carry.
 */
export const liveRouter = createTRPCRouter({
	stream: publicProcedure.subscription(async function* ({
		ctx,
		signal,
	}): AsyncGenerator<StreamFrame> {
		const stream = openStream(ctx.principal, ctx.orchestrator);
		const abort = signal ?? new AbortController().signal;
		try {
			yield { kind: "hello", streamId: stream.id, ts: Date.now() };
			while (!abort.aborted) {
				const frame = await stream.next(KEEPALIVE_MS, abort);
				if (abort.aborted) break;
				yield frame ?? { kind: "ping", ts: Date.now() };
			}
		} finally {
			closeStream(stream);
		}
	}),

	subscribe: publicProcedure
		.input(z.object({ streamId: z.string().min(1).max(64), topics: topicSet }))
		.mutation(({ ctx, input }) =>
			streamOf(ctx.principal, input.streamId).setTopics(input.topics),
		),
});
