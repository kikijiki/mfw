import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

import {
	handleKeyDown,
	registerScope,
	resetSequence,
} from "../../lib/keyboard";
import { useReadTick } from "./CheckPlanPanel";
import { type ApprovalState, approvalOf, approveKey } from "./reviewApproval";

/**
 * Nothing approves before the box under new or changed checks is ticked, by a
 * click or by the `a` key; and a set of checks that comes back is not ticked
 * from before. Each is run for real: the key through the app's own key
 * dispatcher, the tick through the hook the page uses, in React.
 */

const COMMIT = "c".repeat(40);

const clear: ApprovalState = {
	project: "demo",
	taskId: "MFW-1",
	shown: COMMIT,
	plan: { hash: "h" },
	unshown: [{ key: "k1" }],
	unacknowledged: false,
	unread: false,
};

describe("what an approval names", () => {
	test("is sent only when everything it must name is on screen and read", () => {
		expect(approvalOf(clear)).toEqual({
			project: "demo",
			id: "MFW-1",
			commit: COMMIT,
			unshown: ["k1"],
			checksHash: "h",
		});
		const blocked: [string, Partial<ApprovalState>][] = [
			["the box under the checks is not ticked", { unread: true }],
			[
				"files that cannot be shown are not acknowledged",
				{ unacknowledged: true },
			],
			["no commit could be read", { shown: null }],
			["the checks could not be read", { plan: null }],
		];
		for (const [what, over] of blocked)
			expect([what, approvalOf({ ...clear, ...over })]).toEqual([what, null]);
	});
});

/** A key press with just what the dispatcher reads; no DOM. */
function press(key: string): void {
	handleKeyDown({
		key,
		metaKey: false,
		ctrlKey: false,
		altKey: false,
		shiftKey: false,
		isComposing: false,
		target: null,
		preventDefault: () => {},
	} as unknown as KeyboardEvent);
}

const disposers: Array<() => void> = [];
afterEach(() => {
	for (const dispose of disposers.splice(0)) dispose();
	resetSequence();
});

describe("the `a` key", () => {
	const ready = {
		approvable: true,
		pending: false,
		rejectOpen: false,
		unread: false,
	};

	/** Press `a` with the page in this state; how many times it approved. */
	function approvals(over: Partial<typeof ready>): number {
		let runs = 0;
		const dispose = registerScope([
			approveKey({ ...ready, ...over, run: () => runs++ }),
		]);
		press("a");
		dispose();
		return runs;
	}

	test("approves where the button does", () => {
		expect(approvals({})).toBe(1);
	});

	test("does nothing while the box under new or changed checks is unticked", () => {
		expect(approvals({ unread: true })).toBe(0);
	});

	test.each([
		["the decision allows no approval", { approvable: false }],
		["an approval is on its way", { pending: true }],
		["the reject box is open", { rejectOpen: true }],
	])("does nothing when %s", (_what, over) => {
		expect(approvals(over)).toBe(0);
	});
});

/** The hook the page uses, run through a script of what the owner does: each
 *  step is the checks on screen then, and whether they tick the box first. What
 *  it says after each step: whether Approve must still wait. */
function waits(steps: { key: string | null; tick?: true }[]): boolean[] {
	const seen: boolean[] = [];
	const ticked = new Set<number>();
	function Page() {
		const [at, setAt] = useState(0);
		const step = steps[at] as (typeof steps)[number];
		const read = useReadTick(step.key);
		if (step.tick && !ticked.has(at)) {
			ticked.add(at);
			// Another render of this page, as a click would give.
			read.setRead(true);
		} else if (seen.length === at) {
			seen.push(read.unread);
			if (at + 1 < steps.length) setAt(at + 1);
		}
		return null;
	}
	renderToStaticMarkup(<Page />);
	return seen;
}

describe("the tick under new or changed checks", () => {
	test("is not there to begin with, and stays for the set it was given on", () => {
		expect(waits([{ key: "A" }])).toEqual([true]);
		expect(waits([{ key: "A", tick: true }])).toEqual([false]);
	});

	test("is cleared when the set changes, and a set that comes back is not ticked from before", () => {
		expect(
			waits([{ key: "A", tick: true }, { key: "B" }, { key: "A" }]),
		).toEqual([false, true, true]);
		// Ticked again, it is read again.
		expect(
			waits([{ key: "A", tick: true }, { key: "B" }, { key: "A", tick: true }]),
		).toEqual([false, true, false]);
	});

	test("asks nothing where there is nothing to read", () => {
		expect(waits([{ key: null }])).toEqual([false]);
	});
});

describe("the page passes what it has read to every way of approving", () => {
	const file = join(import.meta.dir, "ReviewPage.tsx");
	const source = ts.createSourceFile(
		file,
		readFileSync(file, "utf8"),
		ts.ScriptTarget.Latest,
		true,
	);

	function argumentsOf(name: string): ts.ObjectLiteralExpression[] {
		const found: ts.ObjectLiteralExpression[] = [];
		const visit = (node: ts.Node) => {
			if (
				ts.isCallExpression(node) &&
				node.expression.getText() === name &&
				node.arguments[0] &&
				ts.isObjectLiteralExpression(node.arguments[0])
			)
				found.push(node.arguments[0]);
			ts.forEachChild(node, visit);
		};
		visit(source);
		return found;
	}

	test.each([
		"approvalOf",
		"approveKey",
	])("%s is given the page's own `unread`", (name) => {
		const calls = argumentsOf(name);
		expect(calls).toHaveLength(1);
		const given = calls[0]?.properties.find(
			(p) => p.name?.getText() === "unread",
		);
		// The page's own, not a value written in its place.
		expect(given && ts.isShorthandPropertyAssignment(given)).toBe(true);
	});

	test("the page makes no key of its own for approving", () => {
		const keys: string[] = [];
		const visit = (node: ts.Node) => {
			if (
				ts.isPropertyAssignment(node) &&
				node.name.getText() === "key" &&
				ts.isStringLiteral(node.initializer) &&
				node.initializer.text === "a"
			)
				keys.push(node.getText());
			ts.forEachChild(node, visit);
		};
		visit(source);
		expect(keys).toEqual([]);
	});
});
