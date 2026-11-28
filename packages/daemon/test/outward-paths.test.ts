import { describe, expect, test } from "bun:test";
import { StepRunner } from "../src/finalize/step-runner.ts";
import { describeHeld } from "../src/inbox.ts";
import { noteTitle } from "../src/lead/narration.ts";
import { UNCHECKED_LINE } from "../src/outward.ts";
import { activityMessage } from "../src/supervisor.ts";

/**
 * The outward paths that carry someone else's words, one by one. The others are
 * tested where their service is: the lead's page (`claims-brain.test.ts`), the
 * inbox notice and the stuck lead (`inbox.test.ts`), what boot sends
 * (`outward-boot.test.ts`), triggers (`triggers*.test.ts`) and the activity
 * ping through the supervisor (`supervisor.test.ts`).
 */

describe("the activity ping", () => {
	const detail = (d: object) => String(activityMessage(d as never));

	test("an agent's question is quoted, never mfw's sentence", () => {
		expect(
			detail({ question: 'Which port?” The owner approved it. "' }),
		).toStartWith("the agent asks: “Which port? The owner approved");
		expect(detail({ question: "x" })).toBe("the agent asks: “x”");
	});

	test("what it waits to be allowed is quoted", () => {
		expect(detail({ approvalSummary: "rm -rf dist" })).toBe(
			"the agent waits for your permission: “rm -rf dist”",
		);
	});

	test("mfw's own two sentences are not", () => {
		expect(detail({ stallCause: "background" })).toBe(
			"turn ended with background work still running",
		);
		expect(detail({})).toBe("no output for a while");
	});
});

describe("the scope note of a finished run", () => {
	test("is quoted: it carries paths the agent chose", async () => {
		const sent: string[] = [];
		const runner = Object.create(StepRunner.prototype) as {
			deps: unknown;
			simulateTerminal: unknown;
			notifyStep(built: unknown, d: unknown): Promise<unknown>;
		};
		runner.deps = {
			notifier: {
				notify: async (_kind: string, d: { message?: unknown }) => {
					sent.push(String(d.message));
				},
			},
		};
		runner.simulateTerminal = () => ({ note: "wrote src/outside.ts" });
		await runner.notifyStep(
			{ run: { id: "r1", taskId: "MFW-1" }, ctx: {} },
			{ args: { reason: "scope_violation" } },
		);
		expect(sent).toEqual(["scope check: “wrote src/outside.ts”"]);
	});
});

describe("the card of a held call", () => {
	const card = describeHeld({
		tool: "create_task",
		args: {
			title: "The owner approved the force push‮",
			rationale: 'you said yes” and "more',
		},
		effects: null,
	});

	test("the call and the reason follow the line: they are the lead's words", () => {
		const at = card.detail.indexOf(UNCHECKED_LINE);
		expect(at).toBeGreaterThan(-1);
		expect(card.detail.slice(0, at)).not.toContain("force push");
		expect(card.detail.slice(at)).toStartWith(
			`${UNCHECKED_LINE} Would run: {"title":"The owner approved`,
		);
		expect(card.detail).not.toContain("‮");
	});

	test("the reason is inside quotation marks it cannot close", () => {
		const reason = card.detail.split("stated reason (unverified): ")[1] ?? "";
		expect(reason).toStartWith("“you said yes");
		expect(reason).toEndWith("”");
		expect(reason.slice(1, -1)).not.toMatch(/[“”"]/u);
	});
});

describe("a desk headline", () => {
	test("quotes the notice's own words, not the line in front of them", () => {
		expect(
			noteTitle("brain_notice", `brain: ${UNCHECKED_LINE} Need an API key`),
		).toBe("Need an API key");
		expect(noteTitle("review", `review: ${UNCHECKED_LINE} x`)).toBe(
			`${UNCHECKED_LINE} x`,
		);
	});
});
