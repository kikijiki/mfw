import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Pulse } from "@mfw/daemon/lead/pulse";
import { renderToString } from "react-dom/server";
import { NowRow } from "../plan/NowRow";
import { NOW } from "../plan/testing";
import { createIdleEngine } from "./engine";
import { PulseLine } from "./PulseLine";
import { runKey, SERIES_BUCKET_MS, sumCounts } from "./series";

/** SSR of the rows and the strip: flat when quiet, the host's counts when not, dim when frozen. */

const run = (n: number) => ({
	runId: `run-${n}`,
	taskId: `T-${n}`,
	taskTitle: `Task ${n}`,
	label: `Agent ${n}`,
	model: "claude-opus",
	state: "running",
	activity: "working",
	startedAt: NOW - 60_000,
	liveCostUsd: null,
});

const row = (engine: ReturnType<typeof createIdleEngine>, runs = [run(1)]) =>
	renderToString(
		<NowRow
			project="harbor"
			runs={runs}
			groups={[]}
			waiting={null}
			engine={engine}
			now={NOW}
			spend={null}
			navigate={() => {}}
		/>,
	);

const pulse = (over: Partial<Pulse> = {}): Pulse => {
	const endSlot = Math.floor(NOW / SERIES_BUCKET_MS);
	return {
		now: NOW,
		bucketMs: SERIES_BUCKET_MS,
		buckets: 24,
		endSlot,
		events: [],
		notCounted: [],
		total: new Array(24).fill(0),
		runs: [],
		tasks: [],
		truncated: false,
		...over,
	};
};

describe("the agent's strip", () => {
	test("a quiet agent is a flat line", () => {
		const html = row(createIdleEngine());
		expect(html).toContain('data-quiet=""');
		expect(html).toContain("No activity in the last 12 minutes");
		// every bar is the one-pixel baseline
		expect(html).not.toMatch(/dk-wave__bar"(?![^>]*data-level="0")/);
	});

	test("the host's counts draw as bars, the busiest the tallest, and the words say the total", () => {
		const e = createIdleEngine();
		const counts = new Array(24).fill(0);
		counts[20] = 2;
		counts[23] = 6;
		e.seed(
			pulse({
				total: counts,
				runs: [{ runId: "run-1", taskId: "T-1", counts }],
			}),
		);
		const html = row(e);
		expect(html).not.toContain('data-quiet=""');
		expect(html).toContain("8 events in the last 12 minutes");
		expect(html).toContain('data-last=""');
	});

	test("another agent's events do not draw on this one's strip", () => {
		const e = createIdleEngine();
		const counts = new Array(24).fill(0);
		counts[23] = 5;
		e.seed(pulse({ runs: [{ runId: "run-9", taskId: "T-9", counts }] }));
		expect(row(e)).toContain("No activity");
	});

	test("with the channel down the strip is marked frozen (dimmed, no tick animation)", () => {
		const e = createIdleEngine();
		e.setOnline(false);
		const html = row(e);
		expect(html).toContain('data-frozen=""');
		const css = readFileSync(
			join(import.meta.dir, "../motion/motion.css"),
			"utf8",
		);
		expect(css).toMatch(/\.dk-wave\[data-frozen\] \{[^}]*opacity:/);
		expect(css).toMatch(
			/\.dk-wave\[data-frozen\] \.dk-wave__bar[\s\S]*?transition: none/,
		);
	});

	test("the strip never carries text: only counts and host words", () => {
		const e = createIdleEngine();
		e.series.record(runKey("run-1"), NOW);
		const html = row(e);
		const labels = [
			...html.matchAll(/class="dk-wave[^"]*"[^>]*aria-label="([^"]*)"/g),
		];
		expect(labels.length).toBe(1);
		expect(labels[0]?.[1]).toMatch(/^\d+ events? in the last 12 minutes$/);
	});

	test("reduced motion: the bars' height transition is removed, the sparkline stays static", () => {
		const css = readFileSync(
			join(import.meta.dir, "../motion/motion.css"),
			"utf8",
		);
		const reduce = css.slice(css.indexOf("prefers-reduced-motion"));
		expect(reduce).toMatch(/\.dk-wave__bar[\s\S]*?transition: none/);
		// it is not hidden: only ripples and landing rings are
		expect(reduce).not.toMatch(/\.dk-wave[^{]*\{[^}]*display: none/);
	});
});

describe("the pulse line", () => {
	test("sums desks bucket by bucket, capped like the wire", () => {
		expect(
			sumCounts(
				[
					[1, 2, 3],
					[4, 5, 6],
				],
				3,
			),
		).toEqual([5, 7, 9]);
		expect(
			sumCounts(
				[
					[6000, 0],
					[6000, 0],
				],
				2,
			),
		).toEqual([9999, 0]);
		expect(sumCounts([], 2)).toEqual([0, 0]);
	});

	test("quiet is a flat line, and it names whose pulse it is in host words", () => {
		const html = renderToString(<PulseLine counts={new Array(24).fill(0)} />);
		expect(html).toContain('data-quiet=""');
		expect(html).toContain("No activity in the last 12 minutes (all desks)");
	});

	test("frozen dims it", () => {
		const html = renderToString(<PulseLine counts={[1, 0]} frozen />);
		expect(html).toContain('data-frozen=""');
	});
});
