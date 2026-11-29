import { describe, expect, test } from "bun:test";
import type { Principal, TokenPrincipal } from "@mfw/daemon/auth/service";
import type { TokenScope } from "@mfw/daemon/auth/tokens";
import type {
	EventStore,
	Orchestrator,
	ProjectServices,
	StoredEvent,
} from "@mfw/daemon/services";
import {
	CHANGE_BURST,
	LiveStream,
	MAX_OUTBOX,
	MAX_RUN_OUTPUT_TOPICS,
	MAX_STREAMS_PER_PRINCIPAL,
	MAX_TOPICS,
	openStreamCount,
	type TopicSpec,
} from "../src/live-stream.ts";
import { callerFor, openLive } from "./live-harness.ts";

/** The one stream per tab, through the real router (LEAD-PLAN §3.8, S1). */

const event = (seq: number, project = "p1") =>
	({
		seq,
		ts: seq,
		type: "scheduler.paused",
		payload: { reason: project },
	}) as unknown as StoredEvent;

/** A project's audit log: rows in memory, a bus the test publishes through. */
function fakeProject(name: string) {
	const rows: StoredEvent[] = [];
	const listeners = new Set<(e: StoredEvent) => void>();
	const svc = {
		name,
		events: {
			since: async (seq: number, limit: number) =>
				rows.filter((r) => r.seq > seq).slice(0, limit),
			latestSeq: async () => rows.at(-1)?.seq ?? 0,
			list: async () => [],
		} as unknown as EventStore,
		bus: {
			subscribe(fn: (e: StoredEvent) => void) {
				listeners.add(fn);
				return () => listeners.delete(fn);
			},
		},
		registry: {
			get: async (id: string) =>
				id === "task-run"
					? { kind: "task", state: "running" }
					: { kind: "brain", state: "running" },
			readOutput: async () => ({ chunk: "", size: 0, complete: true }),
		},
	} as unknown as ProjectServices;
	Object.assign(svc, { name, projectRef: `ref:${name}` });
	return {
		svc,
		rows,
		listeners,
		publish(seq: number) {
			const e = event(seq, name);
			rows.push(e);
			for (const l of [...listeners]) l(e);
		},
		/** Commit without delivering: what a disconnected client misses. */
		commit(seq: number) {
			rows.push(event(seq, name));
		},
	};
}

function world(names = ["p1", "p2"]) {
	const projects = new Map(names.map((n) => [n, fakeProject(n)]));
	const usageListeners = new Set<() => void>();
	const orchestrator = {
		list: () => [...projects.values()].map((p) => p.svc),
		get: (n: string) => {
			const p = projects.get(n);
			if (!p) throw new Error(`no project ${n}`);
			return p.svc;
		},
		usage: {
			subscribe(fn: () => void) {
				usageListeners.add(fn);
				return () => usageListeners.delete(fn);
			},
		},
	} as unknown as Orchestrator;
	return {
		projects,
		orchestrator,
		usageListeners,
		p: (n: string) => projects.get(n) as ReturnType<typeof fakeProject>,
	};
}

const owner = (sessionId = "s1"): Principal => ({
	kind: "owner",
	id: `owner:${sessionId}`,
	sessionId,
});
const token = (
	scopes: readonly TokenScope[],
	project: string | null,
	tokenId = "t1",
): TokenPrincipal => ({
	kind: "token",
	id: `token:${tokenId}`,
	tokenId,
	name: "ci",
	scopes,
	project,
	projectRef: project === null ? null : `ref:${project}`,
});

const events = (project: string, sinceSeq = 0): TopicSpec => ({
	kind: "events",
	key: `events:${project}`,
	project,
	sinceSeq,
});
const usage: TopicSpec = { kind: "usage", key: "usage" };
const output = (runId: string, offset = 0, tag = "a"): TopicSpec => ({
	kind: "runOutput",
	key: `out:${runId}:${tag}`,
	project: "p1",
	runId,
	file: "events.jsonl",
	offset,
});

async function subscribers(w: ReturnType<typeof world>) {
	await Bun.sleep(20);
	return [...w.projects.values()].reduce((n, p) => n + p.listeners.size, 0);
}

describe("fan-out: one stream, every desk and the other topics", () => {
	test("envelopes of every project and usage arrive on one stream, tagged", async () => {
		const w = world(["p1", "p2", "p3"]);
		const live = await openLive(callerFor(w.orchestrator, owner()));
		expect(openStreamCount()).toBeGreaterThan(0);
		await live.set([events("p1"), events("p2"), events("p3"), usage]);
		expect(await live.next("usage")).toMatchObject({ kind: "usage" });

		w.p("p1").publish(1);
		w.p("p3").publish(1);
		w.p("p2").publish(1);
		w.p("p1").publish(2);
		const f1 = await live.frame("events:p1");
		expect(f1).toMatchObject({
			kind: "events",
			project: "p1",
			frame: { kind: "event", event: { seq: 1 } },
		});
		expect(await live.next("events:p1")).toMatchObject({
			event: { seq: 2 },
		});
		expect(await live.frame("events:p2")).toMatchObject({ project: "p2" });
		expect(await live.frame("events:p3")).toMatchObject({ project: "p3" });

		for (const fn of w.usageListeners) fn();
		expect(await live.next("usage")).toMatchObject({ kind: "usage" });
		await live.close();
	});

	test("the set is replaced, not added to: a dropped topic stops and lets go of its bus", async () => {
		const w = world();
		const live = await openLive(callerFor(w.orchestrator, owner()));
		await live.set([events("p1"), events("p2"), usage]);
		expect(await subscribers(w)).toBe(2);
		expect(w.usageListeners.size).toBe(1);

		const kept = await live.set([events("p2")]);
		expect(kept.topics).toEqual(["events:p2"]);
		expect(await subscribers(w)).toBe(1);
		expect(w.usageListeners.size).toBe(0);

		w.p("p1").publish(1);
		expect(await live.drain("events:p1")).toEqual([]);
		await live.close();
		expect(await subscribers(w)).toBe(0);
	});

	test("setting a topic already carried keeps the server's cursor: nothing is replayed", async () => {
		const w = world();
		const live = await openLive(callerFor(w.orchestrator, owner()));
		await live.set([events("p1", 0)]);
		w.p("p1").publish(1);
		w.p("p1").publish(2);
		await live.next("events:p1");
		await live.next("events:p1");
		// The client still names its old cursor; the stream does not rewind.
		await live.set([events("p1", 0), events("p2")]);
		expect(await live.drain("events:p1")).toEqual([]);
		w.p("p1").publish(3);
		expect(await live.next("events:p1")).toMatchObject({ event: { seq: 3 } });
		await live.close();
	});

	test("an unknown project fails that topic only", async () => {
		const w = world();
		const live = await openLive(callerFor(w.orchestrator, owner()));
		await live.set([events("p1"), events("gone")]);
		expect(await live.frame("events:gone")).toEqual({
			kind: "topic_error",
			topic: "events:gone",
			code: "not_found",
		});
		w.p("p1").publish(1);
		expect(await live.next("events:p1")).toMatchObject({ event: { seq: 1 } });
		await live.close();
	});

	test("an idle stream heartbeats", async () => {
		const w = world();
		const stream = new LiveStream(owner(), w.orchestrator);
		const ac = new AbortController();
		expect(await stream.next(20, ac.signal)).toBeNull();
		stream.close();
	});
});

describe("authorization matrix", () => {
	test("the owner session carries every topic kind", async () => {
		const w = world();
		const live = await openLive(callerFor(w.orchestrator, owner()));
		const set = await live.set([
			events("p1"),
			events("p2"),
			usage,
			output("brain-run"),
		]);
		expect(set.topics).toHaveLength(4);
		await live.close();
	});

	test("a token bound to P1 gets P1's envelopes and is refused P2 and usage", async () => {
		const w = world();
		const live = await openLive(
			callerFor(w.orchestrator, token(["status:read", "board:read"], "p1")),
		);
		await live.set([events("p1")]);
		await expect(live.set([events("p1"), events("p2")])).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(live.set([events("p1"), usage])).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		// A refused set changed nothing.
		w.p("p2").publish(1);
		w.p("p1").publish(1);
		expect(await live.frame("events:p1")).toMatchObject({ project: "p1" });
		expect(await live.drain("events:p2")).toEqual([]);
		await live.close();
	});

	test("a token bound to P2 never sees P1, whichever topic it names", async () => {
		const w = world();
		const live = await openLive(
			callerFor(
				w.orchestrator,
				token(["status:read", "board:read", "runs:act"], "p2"),
			),
		);
		for (const topic of [events("p1"), output("task-run")]) {
			await expect(live.set([topic])).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
		}
		await live.set([events("p2")]);
		w.p("p1").publish(1);
		expect(await live.drain("events:p1")).toEqual([]);
		w.p("p2").publish(1);
		expect(await live.frame("events:p2")).toMatchObject({ project: "p2" });
		await live.close();
	});

	test("a global token needs the scope for each kind of topic", async () => {
		const w = world();
		const noBoard = await openLive(
			callerFor(w.orchestrator, token(["status:read"], null)),
		);
		await expect(noBoard.set([events("p1")])).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(noBoard.set([output("task-run")])).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await noBoard.close();

		const board = await openLive(
			callerFor(w.orchestrator, token(["status:read", "board:read"], null)),
		);
		await board.set([events("p1"), events("p2")]);
		await expect(board.set([output("task-run")])).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await board.close();

		const runs = await openLive(
			callerFor(w.orchestrator, token(["status:read", "runs:act"], null, "t2")),
		);
		await runs.set([output("task-run")]);
		await expect(runs.set([output("brain-run")])).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await runs.close();
	});

	test("a token without status:read cannot open the stream at all", async () => {
		const w = world();
		const api = callerFor(w.orchestrator, token(["board:read"], "p1"));
		// The manifest check lives in the transport; here the procedure's own
		// gate is the topic rule, and the manifest rule is asserted directly.
		const { tokenRefusal } = await import("../src/token-access.ts");
		expect(
			tokenRefusal(token(["board:read"], "p1"), "live.stream", {}),
		).toMatch(/status:read/);
		expect(
			tokenRefusal(token(["status:read"], "p1"), "live.stream", {}),
		).toBeNull();
		expect(
			tokenRefusal(token(["status:read"], "p1"), "live.subscribe", {
				streamId: "x",
				topics: [],
			}),
		).toBeNull();
		void api;
	});

	test("the authorization runs on every envelope, not only when the topic is set", async () => {
		const w = world();
		const principal = token(["status:read", "board:read"], "p1");
		const live = await openLive(callerFor(w.orchestrator, principal));
		await live.set([events("p1")]);
		w.p("p1").publish(1);
		expect(await live.frame("events:p1")).toMatchObject({ project: "p1" });

		// The credential's reach shrinks while the stream is open.
		(principal as { scopes: readonly TokenScope[] }).scopes = ["status:read"];
		w.p("p1").publish(2);
		expect(await live.frame("events:p1")).toEqual({
			kind: "topic_error",
			topic: "events:p1",
			code: "not_found",
		});
		w.p("p1").publish(3);
		expect(await live.drain("events:p1")).toEqual([]);
		await live.close();
	});

	test("only the credential that opened a stream may change its topics", async () => {
		const w = world();
		const mine = await openLive(callerFor(w.orchestrator, owner("s1")));
		const theirs = callerFor(w.orchestrator, owner("s2"));
		await expect(
			theirs.live.subscribe({ streamId: mine.id, topics: [events("p1")] }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		const aToken = callerFor(
			w.orchestrator,
			token(["status:read", "board:read"], null),
		);
		await expect(
			aToken.live.subscribe({ streamId: mine.id, topics: [events("p1")] }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			theirs.live.subscribe({ streamId: "no-such", topics: [] }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(await mine.set([events("p1")])).toEqual({ topics: ["events:p1"] });
		await mine.close();
	});

	test("a closed stream cannot be changed", async () => {
		const w = world();
		const api = callerFor(w.orchestrator, owner());
		const live = await openLive(api);
		await live.close();
		await expect(live.set([events("p1")])).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});
});

describe("resume: no gap and no duplicate across a reconnect", () => {
	test("a forced disconnect, then the new stream from the client's cursor", async () => {
		const w = world();
		const api = callerFor(w.orchestrator, owner());
		const first = await openLive(api);
		await first.set([events("p1", 0)]);
		for (const seq of [1, 2, 3]) w.p("p1").publish(seq);
		const seen: number[] = [];
		for (let i = 0; i < 3; i++)
			seen.push(((await first.next("events:p1")).event as StoredEvent).seq);
		// The connection drops. Rows commit while nobody listens.
		await first.close();
		expect(await subscribers(w)).toBe(0);
		w.p("p1").commit(4);
		w.p("p1").commit(5);

		const second = await openLive(api);
		await second.set([events("p1", seen.at(-1) ?? 0)]);
		w.p("p1").publish(6);
		for (let i = 0; i < 3; i++)
			seen.push(((await second.next("events:p1")).event as StoredEvent).seq);
		expect(seen).toEqual([1, 2, 3, 4, 5, 6]);
		expect(await second.drain("events:p1")).toEqual([]);
		await second.close();
	});

	test("a transcript resumes at the byte offset it reached", async () => {
		const w = world();
		let content = Buffer.from("abc\n");
		(w.p("p1").svc as unknown as { registry: unknown }).registry = {
			get: async () => ({ kind: "task", state: "running" }),
			readOutput: async (_: string, __: string, offset: number) => ({
				chunk: content.subarray(Math.min(offset, content.length)).toString(),
				size: content.length,
				complete: true,
			}),
		};
		const api = callerFor(w.orchestrator, owner());
		const first = await openLive(api);
		await first.set([output("task-run", 0)]);
		expect(await first.next("out:task-run:a")).toEqual({
			kind: "delta",
			chunk: "abc\n",
			offset: 4,
		});
		await first.close();
		content = Buffer.concat([content, Buffer.from("def\n")]);
		const second = await openLive(api);
		await second.set([output("task-run", 4)]);
		expect(await second.next("out:task-run:a")).toEqual({
			kind: "delta",
			chunk: "def\n",
			offset: 8,
		});
		await second.close();
	});
});

describe("backpressure and bounded buffers", () => {
	test("a client that does not read leaves a bounded outbox, and gets a gap, not a flood", async () => {
		const w = world();
		const stream = new LiveStream(owner(), w.orchestrator);
		await stream.setTopics([events("p1")]);
		const TOTAL = 3000;
		for (let seq = 1; seq <= TOTAL; seq++) w.p("p1").publish(seq);
		await Bun.sleep(50);
		expect(stream.queued).toBeLessThanOrEqual(MAX_OUTBOX);

		// Now read it all: every seq is covered once, by an event or by a gap.
		const ac = new AbortController();
		const covered = new Set<number>();
		let last = 0;
		let gaps = 0;
		for (let i = 0; i < 10_000 && last < TOTAL; i++) {
			const frame = await stream.next(200, ac.signal);
			if (!frame) break;
			if (frame.kind !== "events" || frame.frame.kind === "signal") continue;
			if (frame.frame.kind === "gap") {
				gaps++;
				for (let s = frame.frame.fromSeq + 1; s <= frame.frame.lastSeq; s++)
					covered.add(s);
				last = Math.max(last, frame.frame.lastSeq);
			} else {
				const seq = frame.frame.event.seq;
				expect(covered.has(seq)).toBe(false);
				covered.add(seq);
				last = Math.max(last, seq);
			}
		}
		expect(gaps).toBeGreaterThan(0);
		expect(last).toBe(TOTAL);
		expect(covered.size).toBe(TOTAL);
		stream.close();
	});

	test("one slow topic does not hold another's frames hostage forever", async () => {
		const w = world();
		const stream = new LiveStream(owner(), w.orchestrator);
		await stream.setTopics([events("p1"), events("p2")]);
		for (let seq = 1; seq <= 5; seq++) w.p("p2").publish(seq);
		const ac = new AbortController();
		const got: string[] = [];
		for (let i = 0; i < 5; i++) {
			const f = await stream.next(500, ac.signal);
			if (f && "topic" in f) got.push(f.topic);
		}
		expect(got).toEqual(Array(5).fill("events:p2"));
		stream.close();
	});
});

describe("caps and rate limit", () => {
	test(`more than ${MAX_TOPICS} topics is refused`, async () => {
		const w = world();
		const live = await openLive(callerFor(w.orchestrator, owner()));
		const many = Array.from(
			{ length: MAX_TOPICS + 1 },
			(_, i): TopicSpec => ({ kind: "usage", key: `u${i}` }),
		);
		await expect(live.set(many)).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
		// Distinct keys count even for the same thing; exactly the cap is fine.
		await live.set(many.slice(0, MAX_TOPICS));
		await live.close();
	});

	test(`more than ${MAX_RUN_OUTPUT_TOPICS} transcripts is refused`, async () => {
		const w = world();
		const live = await openLive(callerFor(w.orchestrator, owner()));
		const runs = Array.from({ length: MAX_RUN_OUTPUT_TOPICS + 1 }, (_, i) =>
			output(`r${i}`),
		);
		await expect(live.set(runs)).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
		await live.set(runs.slice(0, MAX_RUN_OUTPUT_TOPICS));
		await live.close();
	});

	test("an oversized key or an empty one is refused by the input", async () => {
		const w = world();
		const live = await openLive(callerFor(w.orchestrator, owner()));
		await expect(
			live.set([{ kind: "usage", key: "x".repeat(201) }]),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(live.set([{ kind: "usage", key: "" }])).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
		await live.close();
	});

	test("a desk attached under a very long name, by a version that did not limit it, is carried", async () => {
		for (const name of [
			"n".repeat(129),
			"n".repeat(600),
			"\u{1F600}".repeat(600),
		]) {
			const w = world([name]);
			const live = await openLive(callerFor(w.orchestrator, owner()));
			await live.set([
				{ kind: "events", key: "events:short", project: name, sinceSeq: 0 },
				{
					kind: "runOutput",
					key: "out:short",
					project: name,
					runId: "task-run",
					file: "events.jsonl",
					offset: 0,
				},
			]);
			await live.close();
		}
		// bounded all the same
		const w = world();
		const live = await openLive(callerFor(w.orchestrator, owner()));
		await expect(
			live.set([
				{ kind: "events", key: "e", project: "n".repeat(5000), sinceSeq: 0 },
			]),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await live.close();
	});

	test("topic changes are rate limited, and refill with time", async () => {
		const w = world();
		const clock = { t: 1_000_000 };
		const stream = new LiveStream(owner(), w.orchestrator, {
			now: () => clock.t,
		});
		for (let i = 0; i < CHANGE_BURST; i++) await stream.setTopics([]);
		await expect(stream.setTopics([])).rejects.toMatchObject({
			code: "TOO_MANY_REQUESTS",
		});
		clock.t += 2000;
		await stream.setTopics([]);
		stream.close();
	});

	test(`one credential holds at most ${MAX_STREAMS_PER_PRINCIPAL} streams`, async () => {
		const w = world();
		const api = callerFor(w.orchestrator, owner("capped"));
		const open = [];
		for (let i = 0; i < MAX_STREAMS_PER_PRINCIPAL; i++)
			open.push(await openLive(api));
		const refused = await api.live
			.stream()
			.then(async (s) => {
				await s[Symbol.asyncIterator]().next();
				return "opened";
			})
			.catch((e: { code?: string }) => e.code);
		expect(refused).toBe("TOO_MANY_REQUESTS");
		// Another credential is unaffected, and a closed stream frees its slot.
		await (await openLive(callerFor(w.orchestrator, owner("other")))).close();
		await open[0]?.close();
		await (await openLive(api)).close();
		for (const l of open.slice(1)) await l.close();
	});
});

describe("usage topic", () => {
	test("a frame at once, one per change, and none for a dropped topic", async () => {
		const w = world();
		const live = await openLive(callerFor(w.orchestrator, owner()));
		await live.set([usage]);
		expect(await live.next("usage")).toMatchObject({ kind: "usage" });
		for (const fn of w.usageListeners) fn();
		expect(await live.next("usage")).toMatchObject({ kind: "usage" });
		await live.set([]);
		for (const fn of w.usageListeners) fn();
		expect(await live.drain("usage")).toEqual([]);
		expect(w.usageListeners.size).toBe(0);
		await live.close();
	});
});
