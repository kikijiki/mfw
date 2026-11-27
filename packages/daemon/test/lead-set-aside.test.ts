import { describe, expect, test } from "bun:test";
import { buildHeadline } from "../src/headlines.ts";
import { type InboxItem, mergeInboxes } from "../src/inbox.ts";
import { pickNote } from "../src/lead/glance.ts";
import { isSetAside, isWaiting } from "../src/lead/note-order.ts";
import { buildProjectSummary } from "../src/project-summary.ts";

/**
 * A note the owner set aside waits for nobody. Every count of what waits asks
 * the one predicate (`note-order.ts`), so none of them depends on what else the
 * daemon changed about the note: these notes keep the class and severity that
 * would otherwise count them.
 */

const note = (id: string, over: Partial<InboxItem> = {}): InboxItem => ({
	id,
	project: "harbor",
	kind: "merge_parked",
	severity: "critical",
	attention: "act",
	title: "t",
	detail: "d",
	ref: "brain",
	runId: id,
	ts: 1,
	...over,
});

const aside = note("aside", { deferred: true });
const open = note("open", { severity: "attention" });

describe("a set-aside note is not waiting", () => {
	test("the predicate", () => {
		expect([isSetAside(aside), isWaiting(aside)]).toEqual([true, false]);
		expect([isSetAside(open), isWaiting(open)]).toEqual([false, true]);
	});

	test("the merged inbox's totals leave it out, and still list it", () => {
		const out = mergeInboxes([[aside, open]]);
		expect(out.items.map((i) => i.id).sort()).toEqual(["aside", "open"]);
		expect(out.counts).toEqual({ total: 1, critical: 0, attention: 1 });
	});

	test("the glance names no note and folds none", () => {
		expect(pickNote([aside])).toEqual({ note: null, folded: 0 });
		expect(pickNote([aside, open])).toMatchObject({
			note: { id: "open" },
			folded: 0,
		});
	});

	test("the headline does not say it needs you", () => {
		const h = buildHeadline({
			project: "harbor",
			landedToday: 0,
			inboxItems: [aside],
			budgets: [],
		});
		expect(h.needsYou).toBe(0);
		expect(h.text).toContain("needs you 0");
	});

	test("the project summary counts neither the note nor a run waiting on it", () => {
		const s = buildProjectSummary({
			project: "harbor",
			taskStatuses: [],
			runs: [{ id: "aside", kind: "task", state: "running" }],
			workspaces: [],
			inboxItems: [aside],
			brain: { enabled: true, state: "idle" },
			spendTodayUsd: 0,
			lastActivityAt: null,
		});
		expect([s.needsYou, s.sessions.waiting]).toEqual([0, 0]);
	});
});
