import { describe, expect, test } from "bun:test";
import { buildBody } from "@mfw/daemon/lead/task";
import { TASK_BODY_MAX } from "@mfw/daemon/lead/types";
import { renderToString } from "react-dom/server";
import SpecMarkdown from "./SpecMarkdown";

/**
 * The largest description the server will serve (60,000 characters after its
 * cut) must render quickly and stay inside its frame. A 1 MB body is cut by
 * `lead.taskBody` before it can reach this renderer, so this is the worst case.
 */
describe("the description at the largest size the server serves", () => {
	const prose = (n: number) =>
		Array.from(
			{ length: n },
			(_, i) =>
				`## Step ${i}\n\nWhen a delivery fails, schedule the next attempt (step ${i}) on a **fixed** backoff and keep the \`log\` line short.\n\n- one\n- two`,
		).join("\n\n");

	test("a 1 MB body is cut to the cap before it is drawn, and draws fast", () => {
		const big = buildBody({ body: prose(12_000), spec: "" });
		expect(big.sections[0]?.chars).toBeGreaterThan(1_000_000);
		const text = big.sections[0]?.text ?? "";
		expect(Array.from(text).length).toBeLessThanOrEqual(TASK_BODY_MAX);
		const t0 = performance.now();
		const html = renderToString(<SpecMarkdown text={text} />);
		const ms = performance.now() - t0;
		expect(html.length).toBeGreaterThan(10_000);
		expect(ms).toBeLessThan(4_000);
	});

	test("one enormous unbroken line is still just text", () => {
		const html = renderToString(
			<SpecMarkdown text={"x".repeat(TASK_BODY_MAX)} />,
		);
		expect(html).toContain("dk-spec__md");
		expect(html).not.toMatch(/<(script|img|iframe)/);
	});
});
