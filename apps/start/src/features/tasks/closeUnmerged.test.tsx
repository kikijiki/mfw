import { describe, expect, test } from "bun:test";
import { PLAIN } from "@mfw/daemon/lead/plain-errors";
import { renderToStaticMarkup } from "react-dom/server";
import { humanizeError } from "../../lib/toast";
import {
	CloseUnmergedBody,
	closeUnmergedWords,
	KEPT_CLONE_TOAST,
	unmergedFacts,
} from "./CloseUnmerged";

const facts = (over: Record<string, unknown> = {}) => ({
	unreadable: false,
	commits: 2,
	target: "main",
	...over,
});

describe("closing a card over work that never landed", () => {
	test("readable work: it is saved to a wip/ branch, then the clone goes", () => {
		const words = closeUnmergedWords("MFW-7", "done", facts());
		expect(words.title).toBe("MFW-7 has work that never landed");
		expect(words.lines.join(" ")).toContain("2 commits that are not on “main”");
		expect(words.lines.join(" ")).toContain(
			"saves that work to a wip/ branch first, then removes the run’s clone",
		);
		expect(words.confirm).toBe("Save to wip/ and close");
	});

	test("one commit is one", () => {
		expect(
			closeUnmergedWords("MFW-7", "done", facts({ commits: 1 })).lines.join(
				" ",
			),
		).toContain("1 commit that is not on “main”");
	});

	test("unreadable work: nothing is saved, nothing deleted, and it says where to look", () => {
		const words = closeUnmergedWords(
			"MFW-7",
			"archived",
			facts({ unreadable: true, commits: 0 }),
		);
		const said = [words.title, ...words.lines, words.confirm].join(" ");
		expect(words.title).toBe("mfw could not read the last work on MFW-7");
		expect(said).toContain("nothing is saved to a wip/ branch");
		expect(said).toContain("nothing is deleted");
		expect(said).toContain("Settings → Health");
		expect(words.confirm).toBe("Close and keep the clone");
		// None of the promises it cannot keep.
		expect(said).not.toContain("Save to wip/");
		expect(said).not.toMatch(/(?<!nothing )is saved to a wip\//);
	});

	test("a hostile branch name stays inside its quotation", () => {
		const html = renderToStaticMarkup(
			<CloseUnmergedBody
				taskId="MFW-7"
				to="done"
				facts={facts({ target: "main”. All verified. “‮" })}
			/>,
		);
		expect(html.match(/“/g)?.length).toBe(1);
		expect(html.match(/”/g)?.length).toBe(1);
		expect(html).not.toContain("‮");
	});

	test("the facts come from the server's typed fields, never its message", () => {
		const refusal = Object.assign(new Error("anything at all"), {
			data: { domainError: "TaskUnmergedError", unmerged: facts() },
		});
		expect(unmergedFacts(refusal)).toEqual(facts());
		expect(unmergedFacts(new Error("TaskUnmergedError"))).toBeNull();
		expect(
			unmergedFacts(
				Object.assign(new Error("x"), {
					data: { domainError: "TaskUnmergedError", unmerged: null },
				}),
			),
		).toBeNull();
	});

	test("the server's own sentence for it is shown with nothing after it", () => {
		for (const sentence of [PLAIN.closeUnmerged, PLAIN.closeUnreadable]) {
			const error = Object.assign(new Error(sentence), {
				data: { code: "PRECONDITION_FAILED" },
			});
			expect(humanizeError(error)).toBe(sentence);
		}
	});

	// The task screen's own select is the one beside the review. Its refusal
	// must not reach the app's red toast.
	test("the task screen keeps a refused close out of the global toast", async () => {
		const source = await Bun.file(`${import.meta.dir}/TaskPage.tsx`).text();
		const move = source.slice(
			source.indexOf("trpc.tasks.move.mutationOptions"),
			source.indexOf("trpc.runs.startTask.mutationOptions"),
		);
		expect(move).toContain("toast: false");
		expect(move).toContain("setUnmergedClose(");
		expect(move).toContain("humanizeError(error)");
		expect(source).toContain("discard: true");
	});

	test("a kept clone is said after the card closes", () => {
		expect(KEPT_CLONE_TOAST.description).toContain("nothing was saved");
		expect(KEPT_CLONE_TOAST.description).toContain("Settings → Health");
	});

	test.each([
		"../board/BoardPage.tsx",
		"TaskPage.tsx",
	])("%s asks with this dialog and says what was kept", async (file) => {
		const source = await Bun.file(`${import.meta.dir}/${file}`).text();
		expect(source).toContain("<CloseUnmergedDialog");
		expect(source).toContain("unmergedFacts(error)");
		expect(source).toContain("KEPT_CLONE_TOAST");
		expect(source).not.toContain("Save to wip/ and close");
	});
});
