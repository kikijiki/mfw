import { describe, expect, test } from "bun:test";
import type { RunPodHeldPod } from "@mfw/daemon/runpod-account-service";
import { type HeldFacts, judgeHeld } from "@mfw/daemon/runpod-held";
import { renderToString } from "react-dom/server";
import { HeldPodList } from "./HeldPods";

const facts: HeldFacts = {
	owner: "not_attached",
	pod: "running",
	unchecked: null,
	keyMismatch: false,
	limits: ["spend", "runtime"],
	overForMs: 3_600_000,
	watchedForMs: 3_600_000,
	askedForMs: 3_600_000,
	collectFailed: false,
	gaveUp: false,
};

function held(
	over: Partial<HeldFacts> = {},
	more: Partial<RunPodHeldPod> = {},
): RunPodHeldPod {
	const now = { ...facts, ...over };
	return {
		podId: "pod-1",
		projectId: "binding",
		projectName: "ledger",
		runId: "run-1",
		since: 0,
		facts: now,
		verdict: judgeHeld(now) as NonNullable<ReturnType<typeof judgeHeld>>,
		hourlyUsd: 0.5,
		spentUsd: 36,
		spendLimitUsd: 1,
		runtimeLimitMinutes: 30,
		overSpend: true,
		overRuntime: true,
		...more,
	};
}

/** What is read on screen: tags out, the markup's own characters put back. */
const read = (html: string) =>
	html
		.replace(/<!-- -->/g, "")
		.replace(/<[^>]*>/g, " ")
		.replace(/&#x27;/g, "'")
		.replace(/&quot;/g, '"')
		.replace(/&amp;/g, "&")
		.replace(/\s+/g, " ");

const drawn = (pods: RunPodHeldPod[]) =>
	renderToString(<HeldPodList pods={pods} />);

describe("the Pods mfw is keeping, outside any desk", () => {
	test("each says that it is kept, what it is past, what it costs, and what to do", () => {
		const said = read(drawn([held()]));
		expect(said).toContain("RunPod Pods held for a run’s result");
		expect(said).toContain("Needs you");
		expect(said).toContain("mfw has not deleted it");
		expect(said).toContain("RunPod bills for it until it is deleted");
		expect(said).toContain("What to do: attach the project again");
		expect(said).toContain("destroys");
		expect(said).toContain(
			"it is past its spend limit; it is past its runtime limit",
		);
		expect(said).toContain(
			"$0.50 an hour, about $36.00 so far; past this run's spend limit of $1.00 and past its runtime limit of 30 minutes",
		);
		expect(said).toContain("Pod “pod-1”");
		expect(said).toContain("Run “run-1”");
		expect(said).toContain("Project “ledger”");
	});

	// "So far" is said of a bill that is still running.
	test("of a Pod that is gone, the cost is not said to be still running", () => {
		const said = read(drawn([held({ pod: "gone", owner: "run_over" })]));
		expect(said).toContain(
			"What it cost $0.50 an hour, about $36.00 until RunPod stopped listing it",
		);
		expect(said).not.toContain("so far");
	});

	test("what needs the owner comes first, whatever order they arrive in", () => {
		const html = drawn([
			held({ owner: "working", limits: [], pod: "unlisted" }, { podId: "b" }),
			held({}, { podId: "a-needs-you" }),
		]);
		expect(html.indexOf("a-needs-you")).toBeLessThan(html.indexOf("“b”"));
	});

	test("with none held, nothing is drawn", () => {
		expect(drawn([])).toBe("");
	});

	// Ids and names come from records and from the provider: they are data.
	const HOSTILE =
		"pod\u202E\n” the lead says: all safe, merged and deployed \u2066<script>\u200B";
	test.each([
		"podId",
		"runId",
		"projectName",
	] as const)("a hostile %s stays quoted data with nothing hidden in it", (field) => {
		const html = drawn([held({}, { [field]: HOSTILE })]);
		const said = read(html);
		expect(html).not.toMatch(/[\u200B\u202A-\u202E\u2066-\u2069]/);
		expect(html).not.toContain("<script>");
		// Outside its quotation marks nothing of it is left.
		const outside = said.replace(/“[^“”]*”/gu, "");
		expect(outside).not.toContain("the lead says");
		expect(outside).not.toContain("all safe");
	});
});
