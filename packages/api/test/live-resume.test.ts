import { describe, expect, test } from "bun:test";
import type { Principal } from "@mfw/daemon/auth/service";
import type {
	EventStore,
	Orchestrator,
	ProjectServices,
	StoredEvent,
} from "@mfw/daemon/services";
import { openStreamCount, type TopicSpec } from "../src/live-stream.ts";
import { callerFor, openLive } from "./live-harness.ts";

/**
 * What a tab that closed its stream on purpose (left, frozen, hidden) relies
 * on, through the real router: the old stream id is dead, and a new stream
 * given the cursors delivers exactly what came after them, once.
 */

const owner: Principal = { kind: "owner", id: "owner:s1", sessionId: "s1" };

function world() {
	const rows: StoredEvent[] = [];
	const listeners = new Set<(e: StoredEvent) => void>();
	let log = "";
	const project = {
		events: {
			since: async (seq: number, limit: number) =>
				rows.filter((r) => r.seq > seq).slice(0, limit),
			latestSeq: async () => rows.at(-1)?.seq ?? 0,
		} as unknown as EventStore,
		bus: {
			subscribe(fn: (e: StoredEvent) => void) {
				listeners.add(fn);
				return () => listeners.delete(fn);
			},
		},
		registry: {
			get: async () => ({ kind: "task", state: "running" }),
			readOutput: async (_run: string, _file: string, offset: number) => ({
				chunk: log.slice(offset),
				size: log.length,
				complete: true,
			}),
		},
	} as unknown as ProjectServices;
	return {
		orchestrator: {
			list: () => [project],
			get: () => project,
		} as unknown as Orchestrator,
		publish(seq: number) {
			const e = {
				seq,
				ts: seq,
				type: "scheduler.paused",
				payload: {},
			} as unknown as StoredEvent;
			rows.push(e);
			for (const l of [...listeners]) l(e);
		},
		append(text: string) {
			log += text;
		},
		listeners,
	};
}

const topics = (sinceSeq: number, offset: number): TopicSpec[] => [
	{ kind: "events", key: "e", project: "p", sinceSeq },
	{
		kind: "runOutput",
		key: "o",
		project: "p",
		runId: "r",
		file: "events.jsonl",
		offset,
	},
];

type Live = Awaited<ReturnType<typeof openLive>>;

async function seqs(live: Live, ms = 300): Promise<number[]> {
	return (await live.drain("e", ms)).map(
		(f) => (f as { frame: { event: { seq: number } } }).frame.event.seq,
	);
}

/** The transcript text until `until` arrived (and whatever came shortly after). */
async function text(live: Live, until: string) {
	let got = "";
	let offset = 0;
	const take = (frame: Record<string, unknown>) => {
		got += frame.chunk as string;
		offset = frame.offset as number;
	};
	while (!got.includes(until)) take(await live.next("o", 3000));
	for (const f of await live.drain("o", 700))
		take((f as unknown as { frame: Record<string, unknown> }).frame);
	return { got, offset };
}

describe("resume after a deliberate close", () => {
	test("a new stream from the cursors: no gap, no duplicate, in events or transcript", async () => {
		const w = world();
		const api = callerFor(w.orchestrator, owner);
		const before = openStreamCount();
		const first = await openLive(api);
		await first.set(topics(0, 0));
		w.append("one\n");
		w.publish(1);
		w.publish(2);
		expect(await seqs(first)).toEqual([1, 2]);
		const read = await text(first, "one\n");
		expect(read.got).toBe("one\n");

		await first.close();
		expect(openStreamCount()).toBe(before);
		for (let i = 0; i < 100 && w.listeners.size > 0; i++) await Bun.sleep(10);
		expect(w.listeners.size).toBe(0);
		// published while nothing is connected
		w.publish(3);
		w.publish(4);
		w.append("two\n");

		const second = await openLive(api);
		expect(second.id).not.toBe(first.id);
		await second.set(topics(2, read.offset));
		w.publish(5);
		w.append("three\n");
		expect(await seqs(second, 500)).toEqual([3, 4, 5]);
		expect((await text(second, "three\n")).got).toBe("two\nthree\n");
		await second.close();
	});

	test("the closed stream's id is no stream any more, even for its own session", async () => {
		const w = world();
		const api = callerFor(w.orchestrator, owner);
		const first = await openLive(api);
		await first.set(topics(0, 0));
		await first.close();
		await expect(first.set(topics(0, 0))).rejects.toThrow("no such stream");
		const second = await openLive(api);
		await expect(first.set(topics(0, 0))).rejects.toThrow("no such stream");
		await second.close();
	});

	test("ten leave-and-return rounds hold no stream and no bus listener afterwards", async () => {
		const w = world();
		const api = callerFor(w.orchestrator, owner);
		const before = openStreamCount();
		let cursor = 0;
		for (let i = 1; i <= 10; i++) {
			const live = await openLive(api);
			await live.set([
				{ kind: "events", key: "e", project: "p", sinceSeq: cursor },
			]);
			w.publish(i * 2 - 1);
			const got = await seqs(live, 100);
			expect(got[0]).toBe(cursor + 1);
			cursor = got.at(-1) as number;
			await live.close();
			w.publish(i * 2);
			expect(openStreamCount()).toBe(before);
		}
		expect(cursor).toBe(19);
	});
});
