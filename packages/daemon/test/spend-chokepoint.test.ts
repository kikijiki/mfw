import { describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { RunEngine } from "../src/run-engine.ts";

/**
 * The guard on the chokepoint of spending limits (`spend-gate.ts`): a new way
 * to start a run or to ask a model fails here until it is shown to pass it.
 * The behaviour of each path is in `spend-gate.test.ts`; this keeps the list of
 * paths complete.
 */

const ROOT = join(import.meta.dir, "../../..");
const SOURCES = ["packages/daemon/src", "packages/api/src"];

async function sources(): Promise<Map<string, string>> {
	const out = new Map<string, string>();
	for (const dir of SOURCES) {
		for (const entry of await readdir(join(ROOT, dir), { recursive: true })) {
			if (!entry.endsWith(".ts")) continue;
			const path = join(ROOT, dir, entry);
			out.set(relative(ROOT, path), await readFile(path, "utf8"));
		}
	}
	return out;
}

const all = await sources();
const read = (file: string) => {
	const text = all.get(file);
	if (text === undefined) throw new Error(`no source ${file}`);
	return text;
};
const filesWith = (pattern: RegExp) =>
	[...all]
		.filter(([, text]) => pattern.test(text))
		.map(([file]) => file)
		.sort();
const count = (text: string, part: string) => text.split(part).length - 1;
/** The text of one method of a class, from its declaration to the next member. */
function method(file: string, declaration: string): string {
	const text = read(file);
	const from = text.indexOf(declaration);
	if (from < 0) throw new Error(`no '${declaration}' in ${file}`);
	const end = text.indexOf("\n\t}\n", from);
	return text.slice(from, end);
}
/** `first` is there and comes before `then`. */
function before(body: string, first: string, then: string) {
	expect(body).toContain(first);
	expect(body).toContain(then);
	expect(body.indexOf(first)).toBeLessThan(body.indexOf(then));
}

const ENGINE = "packages/daemon/src/run-engine.ts";

describe("runs", () => {
	/**
	 * Every method of the engine that starts, prepares or launches a run, and
	 * what in it asks the chokepoint. A new one is added here only with that.
	 */
	const ENTRIES: Record<string, { declaration: string; asks: string }> = {
		startTask: {
			declaration: "\tasync startTask(",
			asks: "this.assertSpendAllows(",
		},
		startGroupRun: {
			declaration: "\tasync startGroupRun(",
			asks: "this.prepareGroupRun(spec, target)",
		},
		prepareGroupRun: {
			declaration: "\tprivate async prepareGroupRun(",
			asks: "this.passSpending(",
		},
		prepareTaskRun: {
			declaration: "\tasync prepareTaskRun(",
			asks: "this.passSpending(",
		},
		startRegressionRepair: {
			declaration: "\tasync startRegressionRepair(",
			asks: "this.passSpending(",
		},
		startImport: {
			declaration: "\tasync startImport(",
			asks: "this.passSpending(",
		},
		startPlan: {
			declaration: "\tasync startPlan(",
			asks: "this.passSpending(",
		},
		startAction: {
			declaration: "\tasync startAction(",
			asks: "this.passSpending(",
		},
		startSession: {
			declaration: "\tasync startSession(",
			asks: "this.passSpending(",
		},
		startBrainTurn: {
			declaration: "\tasync startBrainTurn(",
			asks: "return this.launch({",
		},
		launch: {
			declaration: "\tprivate async launch(",
			asks: "return this.launchPreparedRun(prepared, who)",
		},
		// Writes the row and the workspace; nothing of it spends until a launch.
		prepareRun: {
			declaration: "\tprivate async prepareRun(",
			asks: "this.prepareClaimedRun(spec, targetResolution)",
		},
		// `prepareRun` once the run's turn for a shared login is claimed.
		prepareClaimedRun: {
			declaration: "\tprivate async prepareClaimedRun(",
			asks: "await target.prepare(request)",
		},
		launchPreparedRun: {
			declaration: "\tasync launchPreparedRun(",
			asks: "await this.permitAtLaunch(run, who)",
		},
	};

	test("no method that starts, prepares or launches a run is unlisted", () => {
		const found = Object.getOwnPropertyNames(RunEngine.prototype).filter(
			(name) =>
				/^(start|prepare|launch|resume|retry|spawn|continue|restart|replay)/.test(
					name,
				),
		);
		expect(found.sort()).toEqual(Object.keys(ENTRIES).sort());
	});

	for (const [name, entry] of Object.entries(ENTRIES))
		test(`${name} asks, itself or through the path it names`, () => {
			expect(method(ENGINE, entry.declaration)).toContain(entry.asks);
		});

	/*
	 * What stops a new start path is not a list of names: every sink that starts
	 * a run's process takes a `LaunchPermit` in its request (a request without
	 * one does not type-check, `launch-permit.test.ts`) and redeems it before
	 * anything else (a look-alike is refused when it runs). These keep the two
	 * things that rests on: one maker of permits, and no sink that skips it.
	 */
	test("one place asks for a permit, and only the chokepoint makes one", () => {
		expect(
			filesWith(/(?<!function )\bpermitLaunch\(/),
			"permitLaunch() calls",
		).toEqual([ENGINE]);
		expect(count(read(ENGINE), "permitLaunch(")).toBe(1);
		expect(method(ENGINE, "\tprivate async permitAtLaunch(")).toContain(
			"await permitLaunch(",
		);
		expect(filesWith(/\bas (unknown as )?LaunchPermit\b/)).toEqual([
			"packages/daemon/src/spend-gate.ts",
		]);
		before(
			method(ENGINE, "\tasync launchPreparedRun("),
			"await this.permitAtLaunch(run, who)",
			"await target.launch(",
		);
	});

	test("every sink redeems the permit before it does anything", () => {
		// The classes with a `launch(request | spec)` of their own.
		const sinks = filesWith(/\n\tasync launch\((request|spec): /);
		expect(sinks).toEqual(
			[
				"packages/daemon/src/agent-host.ts",
				"packages/daemon/src/local-execution-target.ts",
				"packages/daemon/src/runpod-execution-target.ts",
				"packages/daemon/src/ssh-execution-target.ts",
			].sort(),
		);
		for (const file of sinks) {
			const body = method(file, "\tasync launch(");
			const first = body
				.split("\n")
				.slice(1)
				.map((line) => line.trim())
				.find((line) => line && !line.startsWith("//"));
			// The local target spawns nothing: it hands the permit to the host.
			if (file.endsWith("local-execution-target.ts")) {
				expect(body).toContain("permit: request.permit,");
				continue;
			}
			expect(`${file}: ${first}`).toStartWith(`${file}: redeemLaunchPermit(`);
		}
	});

	test("the local host is started by the local target alone", () => {
		expect(filesWith(/\bhost\.launch\(/)).toEqual([
			"packages/daemon/src/local-execution-target.ts",
		]);
	});

	test("the engine cannot be built without the gate", () => {
		expect(read(ENGINE)).toContain("\tspending: SpendingGate;\n");
		expect(read(ENGINE)).toContain(
			"\townerPaused: (taskId: string) => Promise<boolean>;\n",
		);
		expect(method(ENGINE, "\tprivate passSpending(")).toContain(
			"return admitStart(this.deps, label, subject, who, record);",
		);
		const gate = read("packages/daemon/src/spend-gate.ts");
		before(
			gate.slice(gate.indexOf("export async function admitStart(")),
			"await deps.ownerPaused(subject.taskId)",
			"await deps.spending.admit(",
		);
		expect(read(ENGINE)).toContain(
			"\tdispatchStopped: () => Promise<{ reason: string } | null>;\n",
		);
		expect(read("packages/daemon/src/boot.ts")).toContain(
			"\t\tspending: budgets,\n",
		);
	});
});

describe("model calls", () => {
	test("a model is asked in two places, each after the question", () => {
		expect(filesWith(/\.complete\(/)).toEqual([
			// The pass-through that hands `BrainService` the live transport.
			"packages/daemon/src/boot.ts",
			"packages/daemon/src/brain-runtime/chat.ts",
			"packages/daemon/src/brain.ts",
		]);
		expect(count(read("packages/daemon/src/boot.ts"), ".complete(")).toBe(1);
		expect(read("packages/daemon/src/boot.ts")).toContain(
			"complete: (prompt, o) => brainInference().complete(prompt, o),",
		);
		const brain = read("packages/daemon/src/brain.ts");
		expect(count(brain, "inference.complete(")).toBe(1);
		expect(count(brain, "this.infer(")).toBe(1);
		before(
			method("packages/daemon/src/brain.ts", "\tprivate async runDecision<R>("),
			"await this.spendingRefuses()",
			"await this.infer(",
		);
		const chat = read("packages/daemon/src/brain-runtime/chat.ts");
		expect(count(chat, "client.complete(")).toBe(1);
		expect(count(chat, "this.runModel(")).toBe(1);
		before(
			method(
				"packages/daemon/src/brain-runtime/chat.ts",
				"\tprivate async admit(",
			),
			".admit(",
			"this.modelTurn = true",
		);
	});

	test("model transports are built only where those two are fed", () => {
		expect(
			filesWith(
				/new (SandboxedCriticInference|AgentReviewInference|OpenAICompatibleInference)\(|(?<!function )(criticInferenceFor|chatInferenceFor)\(/,
			),
		).toEqual([
			"packages/daemon/src/boot.ts",
			"packages/daemon/src/brain-runtime/chat.ts",
			"packages/daemon/src/critic-inference.ts",
		]);
		expect(filesWith(/\brunOneShotAgent\)\(|await runOneShotAgent\(/)).toEqual([
			"packages/daemon/src/agent-review.ts",
			"packages/daemon/src/critic-inference.ts",
		]);
	});

	test("a lead turn asks before it is recorded", () => {
		before(
			method(
				"packages/daemon/src/brain-runtime/runtime.ts",
				"\tprivate async maybeStart(",
			),
			"await this.maySpend(chosen.route)",
			"return this.startTurn(",
		);
	});
});

describe("a limit is never read from a hold", () => {
	test("no start path looks at a hold's reason to find a budget", () => {
		for (const file of [
			ENGINE,
			"packages/daemon/src/brain.ts",
			"packages/daemon/src/brain-runtime/runtime.ts",
			"packages/daemon/src/brain-runtime/chat.ts",
			"packages/daemon/src/project-dispatch-admission.ts",
		])
			expect(read(file)).not.toMatch(/reason [!=]== "budget"/);
		// `budgetHold`, the scheduler's early skip, is no part of the engine.
		expect(read(ENGINE)).not.toContain("budgetHold");
	});

	test("the gate counts afresh: no interval, no earlier pass", () => {
		const admit = method(
			"packages/daemon/src/budgets.ts",
			"\tprivate async admitNow(",
		);
		expect(admit).toContain("await this.evaluateNow(subject.runId)");
		expect(admit).not.toContain("this.tick(");
		expect(admit).not.toContain("holds.");
	});
});
