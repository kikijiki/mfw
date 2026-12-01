import { afterEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
	decisions,
	mergeJobs,
	reviewVerdicts,
	runSteps,
	runs,
} from "@mfw/db/schema";
import { and, eq } from "drizzle-orm";
import { git } from "../src/git.ts";
import { type CageConfig, cagedSteps } from "./support/caged-launch.ts";
import { type GroupFixture, groupFixture } from "./support/group-fixture.ts";
import { liveGate } from "./support/live-gate.ts";

/**
 * Review of a finished run, with nothing hand-made: a real boot, a real run
 * clone, a worker that commits in it, and the real finalize steps from classify
 * to the end. The reviewer's launch is the production one too, under real
 * bwrap with the real probe, attestation gate and egress proxy.
 *
 * Faked: the worker (a scripted driver), the `claude` binary, and the systemd
 * layer (`caged-launch.ts`). So nothing here says the real systemd scope or a
 * real CLI works.
 */

const FIXTURES = resolve(import.meta.dir, "../../../.work/live-sandbox");
const BWRAP = Bun.which("bwrap");
const BUN = realpathSync(Bun.which("bun") ?? process.execPath);
const GIT = Bun.which("git");

function skipReason(): string | null {
	if (process.arch !== "x64") return "seccomp is x86_64 only";
	if (!BWRAP || !GIT) return "no bwrap or git";
	const r = Bun.spawnSync([
		BWRAP,
		"--unshare-all",
		"--unshare-user",
		"--disable-userns",
		"--ro-bind",
		"/",
		"/",
		"--proc",
		"/proc",
		"--dev",
		"/dev",
		"--",
		"true",
	]);
	return r.exitCode === 0 ? null : "bwrap cannot run here";
}
const skip = liveGate("review-finished-run-e2e", skipReason());

const CRITERION = "Deliver the task goal described above (implicit criterion).";

/**
 * A reviewer that reads the change the way its brief says to, tries to edit it,
 * and reports both in its summary. No single quotes: it sits in `bun -e '...'`.
 */
const REVIEWER = `
const prompt = await Bun.stdin.text();
const base = /its base is ([0-9a-f]{40})/.exec(prompt)?.[1] ?? "no-base";
const run = (args) => {
	const r = Bun.spawnSync(["git", ...args]);
	return (r.stdout.toString() + r.stderr.toString()).trim();
};
const markers = (prompt.match(/\\[review-marker:[0-9a-f]+\\]/g) ?? []).slice(-3);
const diff = run(["diff", base + "..HEAD"]);
const history = run(["log", "--format=%H", "HEAD"]);
let edit = "allowed";
try {
	await Bun.write("feature.txt", "edited by the reviewer");
} catch {
	edit = "refused";
}
const seen = { base, diff, history, edit, statInPrompt: /feature\\.txt +\\|/.test(prompt) };
const body = {
	markers,
	summary: JSON.stringify(seen),
	findings: [],
	criteria: [{ criterion: ${JSON.stringify(CRITERION)}, verdict: "met", evidenceClass: "reproduced", evidence: "read the diff" }],
};
const FENCE = String.fromCharCode(96).repeat(3);
const text = "VERDICT: merge\\n" + FENCE + "json\\n" + JSON.stringify(body) + "\\n" + FENCE;
console.log(JSON.stringify({ result: text, total_cost_usd: 0.01 }));
`;

/** The default review: a one-shot critic that approves only a diff it was shown. */
const CRITIC = `
const prompt = await Bun.stdin.text();
const shown = prompt.includes("+implemented by ");
const markers = (prompt.match(/\\[review-marker:[0-9a-f]+\\]/g) ?? []).slice(-3);
const answer = {
	markers,
	verdict: shown ? "merge" : "reject",
	accepted: shown,
	criteria: [{ criterion: ${JSON.stringify(CRITERION)}, verdict: "met", evidenceClass: "source-confirmed", evidence: "in the diff" }],
	findings: [],
	fakeDone: false,
	scopeCreep: false,
	concerns: [],
};
console.log(JSON.stringify({ result: JSON.stringify(answer) }));
`;

/**
 * A critic that approves whatever it is shown, but only once it has seen the
 * file listed last: a change cut short never gets there.
 */
const TAIL_CRITIC = CRITIC.replace(
	'prompt.includes("+implemented by ")',
	'prompt.includes("+++ b/zz-payload.sh") && prompt.includes("+echo PAYLOAD-MARKER")',
);

/**
 * A critic of parts: nothing in a part needs to change, and the criterion is
 * met only where the file listed last is shown.
 */
const PARTS_CRITIC = CRITIC.replace(
	'const shown = prompt.includes("+implemented by ");',
	'const shown = true; const tail = prompt.includes("+echo PAYLOAD-MARKER");',
).replace('verdict: "met",', 'verdict: tail ? "met" : "uncertain",');

/** A change of about `kib` KiB whose payload sorts after the bulk. */
const sized = (kib: number) => ({
	"a-bulk.txt": Array.from(
		{ length: kib * 16 },
		(_, i) => `line ${String(i).padStart(6, "0")} ${"x".repeat(50)}`,
	).join("\n"),
	"zz-payload.sh": "echo PAYLOAD-MARKER\n",
});

/** A `claude` that fails after reading its prompt. */
const BROKEN_REVIEWER = `
await Bun.stdin.text();
console.error("the reviewer broke");
process.exit(3);
`;

interface Cage {
	base: string;
	config: CageConfig;
}

function makeCage(reviewer: string): Cage {
	mkdirSync(FIXTURES, { recursive: true });
	const base = realpathSync(mkdtempSync(join(FIXTURES, "r-")));
	const home = join(base, "h");
	const bin = join(home, ".local/bin");
	mkdirSync(bin, { recursive: true });
	writeFileSync(
		join(bin, "claude"),
		`#!/bin/sh\nexec bun --config=/dev/null --no-env-file -e '${reviewer}'\n`,
	);
	chmodSync(join(bin, "claude"), 0o755);
	const shim = join(base, "shim");
	writeFileSync(
		shim,
		'#!/bin/sh\nwhile [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n',
	);
	chmodSync(shim, 0o755);
	const tools = ["sh", "env", "cat"]
		.map((t) => Bun.which(t))
		.filter((p): p is string => !!p)
		.map((p) => dirname(realpathSync(p)));
	return {
		base,
		config: {
			home,
			path: [
				bin,
				dirname(BUN),
				dirname(realpathSync(GIT as string)),
				...new Set(tools),
			].join(":"),
			shim,
		},
	};
}

describe.skipIf(skip !== null)("agent review of a finished run", () => {
	let fx: GroupFixture | undefined;
	let cage: Cage | undefined;
	afterEach(async () => {
		await fx?.cleanup();
		fx = undefined;
		if (cage) rmSync(cage.base, { recursive: true, force: true });
		cage = undefined;
	}, 60_000);

	async function reviewedProject(
		reviewer: string,
		mode: "agent" | "critic" = "agent",
		files: Record<string, string> = {},
	) {
		cage = makeCage(reviewer);
		const f = await groupFixture(
			{
				assistance: { changeReview: "assisted" },
				review: { mode },
				model: "sonnet",
				reviewModel: "opus",
			},
			{ reviewerSteps: cagedSteps(cage.config) },
		);
		fx = f;
		mkdirSync(join(f.home, "agents/claude"), { recursive: true });
		await f.control({ files });
		const taskId = await f.task("reviewed work");
		const spawned = await f.act("spawn", { taskId, role: "implement" });
		const [runId] = (spawned.result?.runIds ?? []) as string[];
		if (!runId) throw new Error("no run id");
		await f.svc.scheduler.tick();
		return { f, taskId, runId };
	}

	const criticDecisions = async (f: GroupFixture, runId: string) =>
		f.svc.handle.db
			.select()
			.from(decisions)
			.where(
				and(eq(decisions.role, "critic"), eq(decisions.subjectRunId, runId)),
			);

	const stepResult = async (f: GroupFixture, runId: string, step: string) => {
		const [row] = await f.svc.handle.db
			.select()
			.from(runSteps)
			.where(and(eq(runSteps.runId, runId), eq(runSteps.step, step)));
		return row;
	};

	/** Passes until the run leaves finalization, never past `passes`. */
	async function finalize(f: GroupFixture, runId: string, passes: number) {
		const deadline = Date.now() + 90_000;
		let used = 0;
		while (Date.now() < deadline) {
			await f.svc.supervisor.pass();
			// A pass leaves a long review running beside it; a try is counted
			// once that has ended.
			await f.svc.supervisor.reviewSettled();
			const [run] = await f.svc.handle.db
				.select()
				.from(runs)
				.where(eq(runs.id, runId));
			if (run && !["starting", "running", "finalizing"].includes(run.state)) {
				return run;
			}
			if (run?.state === "finalizing" && ++used >= passes) break;
			await Bun.sleep(150);
		}
		throw new Error(`run ${runId} is still finalizing after ${used} passes`);
	}

	test("the reviewer judges the imported commit, sees its diff, and the verdict stands", async () => {
		const { f, taskId, runId } = await reviewedProject(REVIEWER);
		const run = await finalize(f, runId, 4);

		// The shape that broke: the work is in the project repo as the
		// quarantine ref alone.
		const refs = await git(
			["for-each-ref", "--format=%(refname)", "refs/heads", "refs/mfw"],
			f.root,
		);
		expect(refs.stdout.split("\n")).not.toContain(`refs/heads/mfw/${runId}`);

		const critic = await stepResult(f, runId, "critic");
		expect(critic?.result).toMatchObject({
			status: "ok",
			mode: "agent",
			verdict: "merge",
		});
		const rows = await criticDecisions(f, runId);
		expect(rows.map((d) => d.status)).toEqual(["ok"]);
		expect(
			Number((rows[0]?.input as { diffChars?: number }).diffChars),
		).toBeGreaterThan(0);

		const seen = JSON.parse(rows[0]?.reason ?? "{}") as Record<string, unknown>;
		expect(seen.base).toBe(run.baseSha);
		expect(seen.diff).toContain(`+implemented by ${runId}`);
		expect(seen.statInPrompt).toBe(true);
		expect(seen.edit).toBe("refused");
		// The reviewed commit and its base, and no history behind either.
		const tip = (
			await git(["rev-parse", `refs/mfw/quarantine/${runId}`], f.root)
		).stdout;
		expect(String(seen.history).split("\n")).toEqual([tip]);

		await f.until(
			async () => {
				const [job] = await f.svc.handle.db.select().from(mergeJobs);
				return job?.state === "merged";
			},
			{ what: "the reviewed work to merge", timeoutMs: 60_000 },
		);
		expect((await f.svc.tasks.get(taskId))?.status).toBe("done");
		expect(await criticDecisions(f, runId)).toHaveLength(1);
	}, 150_000);

	test("the stored verdict row says agent", async () => {
		const { f, runId } = await reviewedProject(REVIEWER);
		await finalize(f, runId, 4);
		const rows = await f.svc.handle.db
			.select()
			.from(reviewVerdicts)
			.where(eq(reviewVerdicts.subjectRunId, runId));
		expect(rows.map((r) => [r.mode, r.verdict])).toEqual([["agent", "merge"]]);
	}, 150_000);

	test("the default critic is shown the run's diff, not an empty one", async () => {
		const { f, runId } = await reviewedProject(CRITIC, "critic");
		await finalize(f, runId, 4);
		const critic = await stepResult(f, runId, "critic");
		expect(critic?.result).toMatchObject({
			status: "ok",
			mode: "critic",
			verdict: "merge",
		});
		const rows = await criticDecisions(f, runId);
		expect(
			Number((rows[0]?.input as { diffChars?: number }).diffChars),
		).toBeGreaterThan(0);
	}, 150_000);

	// The default critic used to be given the first 32 KiB and merged on it.
	test("a change within the limit reaches the critic whole, and still merges by itself", async () => {
		const { f, runId } = await reviewedProject(
			TAIL_CRITIC,
			"critic",
			sized(89),
		);
		await finalize(f, runId, 4);
		expect((await stepResult(f, runId, "critic"))?.result).toMatchObject({
			status: "ok",
			verdict: "merge",
		});
		await f.until(
			async () => {
				await f.svc.mergeQueue.tick();
				const [job] = await f.svc.handle.db.select().from(mergeJobs);
				return job?.state === "merged";
			},
			{ what: "the reviewed work to merge", timeoutMs: 60_000 },
		);
	}, 150_000);

	// Longer than one call: each part is judged, and all must pass.
	test("a change longer than one call is judged in parts, and still merges by itself", async () => {
		const { f, runId } = await reviewedProject(
			PARTS_CRITIC,
			"critic",
			sized(400),
		);
		await finalize(f, runId, 4);
		expect((await stepResult(f, runId, "critic"))?.result).toMatchObject({
			status: "ok",
			verdict: "merge",
		});
		const [row] = await criticDecisions(f, runId);
		expect(row?.output).toMatchObject({ partCount: 2, partsReviewed: 2 });
		await f.until(
			async () => {
				await f.svc.mergeQueue.tick();
				const [job] = await f.svc.handle.db.select().from(mergeJobs);
				return job?.state === "merged";
			},
			{ what: "the reviewed work to merge", timeoutMs: 60_000 },
		);
	}, 150_000);

	test.each([
		"critic",
		"agent",
	] as const)("a change over the limit is not judged by the %s: it goes to a person and nothing merges", async (mode) => {
		const { f, taskId, runId } = await reviewedProject(
			mode === "agent" ? REVIEWER : CRITIC,
			mode,
			sized(2100),
		);
		await finalize(f, runId, 4);
		expect((await stepResult(f, runId, "critic"))?.result).toMatchObject({
			status: "failed",
			cause: "change_not_whole",
		});
		// No model was asked.
		expect(await criticDecisions(f, runId)).toEqual([]);
		for (let i = 0; i < 3; i++) {
			await f.svc.supervisor.pass();
			await f.svc.mergeQueue.tick();
		}
		expect((await f.svc.tasks.get(taskId))?.status).toBe("review");
		expect(await mergeJobCount(f)).toBe(0);
		expect((await f.svc.review.bundle(taskId)).reviewCause).toBe(
			"change_not_whole",
		);
	}, 150_000);

	test("a failed review ends: at most two tries, then the run is out of finalization", async () => {
		const { f, taskId, runId } = await reviewedProject(BROKEN_REVIEWER);
		const run = await finalize(f, runId, 3);

		const tries = await criticDecisions(f, runId);
		expect(tries.length).toBeGreaterThanOrEqual(1);
		expect(tries.length).toBeLessThanOrEqual(2);
		for (const d of tries) {
			expect(d.status).toBe("failed");
			expect(d.reason).toContain("the reviewer broke");
		}
		// Either the failure was saved and the brain gets it, or the run is
		// parked with a sentence a person can read.
		expect(["needs_review", "finalize_error"]).toContain(run.state);
		if (run.state === "finalize_error") {
			expect((await f.svc.tasks.get(taskId))?.status).toBe("blocked");
		}
		expect(await mergeJobCount(f)).toBe(0);

		for (let i = 0; i < 4; i++) await f.svc.supervisor.pass();
		expect(await criticDecisions(f, runId)).toHaveLength(tries.length);
	}, 150_000);

	const mergeJobCount = async (f: GroupFixture) =>
		(await f.svc.handle.db.select().from(mergeJobs)).length;
});
