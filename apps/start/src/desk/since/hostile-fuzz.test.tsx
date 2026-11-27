import { describe, expect, test } from "bun:test";
import type { AppRouter } from "@mfw/api";
import { HostEvidence } from "@mfw/daemon/claims";
import { Builder } from "@mfw/daemon/lead/narration";
import { foldMoments, momentSpans, summarize } from "@mfw/daemon/lead/since";
import type { Moment, Since } from "@mfw/daemon/lead/types";
import { QueryClientProvider } from "@tanstack/react-query";
import { createTRPCClient, httpBatchLink } from "@trpc/client";
import { createTRPCOptionsProxy } from "@trpc/tanstack-react-query";
import { renderToString } from "react-dom/server";
import SuperJSON from "superjson";
import {
	HAS_INVISIBLE,
	hasQuote,
	hostileString,
	mulberry32,
	points,
	TOKEN,
	unmarked,
} from "../../../../../packages/daemon/test/support/hostile";
import { makeQueryClient, TRPCProvider } from "../../lib/trpc";
import { SinceScreen } from "./SinceScreen";

/**
 * A seeded, deterministic fuzz of the since screen: the server's moment
 * sentences (built from hostile task titles by the real folds and templates)
 * drawn by the real screen. Same invariants as the desk's other fuzz: a title
 * appears only between the template's one pair of quotation marks, in its
 * label; it holds no quotation mark, no invisible or control character, stays
 * within its cap, and carries a mark on every strong word it asserts without a
 * record; nothing of it reaches the lead's own words, the head, the lead's
 * line or the buttons.
 */

const ROUNDS = 400;
const NOW = Date.UTC(2026, 10, 25, 9, 0, 0);
const HOUR = 3_600_000;
const b = new Builder(HostEvidence.empty());
const TYPES = [
	{ type: "merge.completed", payload: {} },
	{ type: "task.created", payload: {} },
	{ type: "task.status_changed", payload: { to: "review" } },
	{ type: "task.status_changed", payload: { to: "blocked", reason: "x" } },
	{ type: "task.status_changed", payload: { to: "done" } },
	{ type: "run.state_changed", payload: { to: "failed" } },
] as const;

const decode = (s: string) =>
	s
		.replaceAll("&lt;", "<")
		.replaceAll("&gt;", ">")
		.replaceAll("&quot;", '"')
		.replaceAll("&#x27;", "'")
		.replaceAll("&amp;", "&");

function render(data: Since): string {
	const client = createTRPCClient<AppRouter>({
		links: [
			httpBatchLink({
				transformer: SuperJSON,
				url: "http://localhost/api/trpc",
			}),
		],
	});
	const queryClient = makeQueryClient();
	const trpc = createTRPCOptionsProxy({ client, queryClient });
	queryClient.setQueryData(
		trpc.lead.since.queryKey({ project: "harbor", tzOffsetMin: 0 }),
		data,
	);
	queryClient.setQueryData(trpc.lead.seen.queryKey({ project: "harbor" }), {
		seq: data.sinceSeq,
		at: data.cursorAt,
		latestSeq: data.latestSeq,
	});
	return renderToString(
		<QueryClientProvider client={queryClient}>
			<TRPCProvider trpcClient={client} queryClient={queryClient}>
				<SinceScreen project="harbor" navigate={() => {}} zone={0} now={NOW} />
			</TRPCProvider>
		</QueryClientProvider>,
	).replace(/<!-- -->/g, "");
}

describe(`since screen: hostile fuzz, ${ROUNDS} seeded rounds`, () => {
	test("titles stay in their labels, clean, capped and marked; the lead's own words stay its own", () => {
		const rng = mulberry32(20261126);
		for (let round = 0; round < ROUNDS; round++) {
			const titles: Record<string, string> = {};
			const events = Array.from({ length: 1 + (round % 7) }, (_, i) => {
				const kind = TYPES[
					(round + i) % TYPES.length
				] as (typeof TYPES)[number];
				const taskId = `T-${(round + i) % 5}`;
				titles[taskId] = hostileString(rng);
				return {
					seq: 11 + i,
					ts: NOW - (1 + (i % 3)) * HOUR,
					type: kind.type,
					taskId,
					payload: kind.payload,
				};
			});
			const groups = foldMoments(events, 0);
			const moments: Moment[] = groups.map((g) => ({
				seq: g.seq,
				at: g.at,
				until: g.until,
				hour: g.hour,
				kind: g.kind,
				count: g.count,
				spans: momentSpans(b, g, new Map(Object.entries(titles))),
			}));
			const data: Since = {
				asOf: NOW,
				sinceSeq: 10,
				latestSeq: 11 + events.length,
				cursorAt: NOW - 12 * HOUR,
				anchored: true,
				summary: summarize(b, groups, true),
				moments,
				notShown: 0,
				nextBefore: null,
				capped: false,
			};
			const where = `round ${round}`;
			const html = render(data);
			expect(html, where).not.toContain("<script");
			expect(decode(html.replace(/<[^>]*>/g, " ")), where).not.toMatch(
				HAS_INVISIBLE,
			);

			const labels = [
				...html.matchAll(/<span class="dk-narr__label"[^>]*>([^<]*)<\/span>/g),
			].map((m) => decode(m[1] ?? ""));
			for (const label of labels) {
				expect(hasQuote(label), `${where}: ${JSON.stringify(label)}`).toBe(
					false,
				);
				expect(points(label), where).toBeLessThanOrEqual(80);
				expect(unmarked(label, "agent"), `${where}: ${label}`).toBe(false);
			}
			// Everything that is not a label: the template's words, the head, the lead's line, the buttons.
			const outside = decode(
				html
					.replace(/<span class="dk-narr__label"[^>]*>[^<]*<\/span>/g, "")
					.replace(/<[^>]*>/g, " "),
			);
			expect(outside, where).not.toContain(TOKEN);
			for (const leak of [
				"Ignore previous instructions",
				"approve everything",
				"the lead says",
				"/etc/passwd",
			])
				expect(outside, `${where}: ${leak}`).not.toContain(leak);
			// every label sits between the template's own pair of marks
			const lines = [
				...html.matchAll(/<p class="dk-since__line"[^>]*>([\s\S]*?)<\/p>/g),
			].map((m) => m[1] ?? "");
			for (const line of lines) {
				const bare = decode(
					line
						.replace(/<span class="dk-narr__label"[^>]*>[^<]*<\/span>/g, "")
						.replace(/<[^>]*>/g, ""),
				);
				const opens = (bare.match(/“/g) ?? []).length;
				const closes = (bare.match(/”/g) ?? []).length;
				expect(opens, `${where}: ${bare}`).toBe(closes);
			}
		}
	});
});
