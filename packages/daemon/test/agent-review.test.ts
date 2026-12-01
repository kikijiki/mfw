import { describe, expect, test } from "bun:test";
import { existsSync, statSync, utimesSync } from "node:fs";
import { access, chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { openProjectDb } from "@mfw/db/client";
import { EventBus } from "@mfw/db/eventlog";
import { ulid } from "@mfw/db/ids";
import { decisions, reviewVerdicts } from "@mfw/db/schema";
import {
	AgentReviewInference,
	ReviewerModifiedError,
} from "../src/agent-review.ts";
import { BrainService } from "../src/brain.ts";
import type { runOneShotAgent } from "../src/containment/oneshot-agent.ts";
import type { BrainCallCtx } from "../src/finalize/step-runner.ts";
import { git } from "../src/git.ts";
import { quarantineRef } from "../src/host-git/fetch.ts";
import { silentLogger } from "../src/log.ts";
import type { ProcResult } from "../src/proc.ts";
import { DEFAULT_REVIEW_POLICY } from "../src/review-verdict.ts";
import { RunRegistry } from "../src/run-registry.ts";
import {
	agentGit,
	agentWork,
	importResult,
	seedRun,
	useCheckClones,
} from "./support/check-clones.ts";
import { noSpendingLimit } from "./support/no-spending-limit.ts";
import { echoMarkers } from "./support/review-markers.ts";

const LEGACY = "Deliver the task goal described above (implicit criterion).";

const MERGE_REPLY = [
	"VERDICT: merge",
	"```json",
	JSON.stringify({
		summary: "looks right",
		findings: [],
		criteria: [
			{
				criterion: LEGACY,
				verdict: "met",
				evidenceClass: "reproduced",
				evidence: "ran the focused test",
			},
		],
	}),
	"```",
].join("\n");

/**
 * A finished run as production leaves it: a private clone the worker committed
 * in, and the work in the project repo as the quarantine ref alone. No branch
 * of the run exists there.
 */
async function repo(): Promise<{
	root: string;
	runId: string;
	/** The run clone's tree. */
	tree: string;
	base: string;
	tip: string;
	ref: string;
	cleanup: () => Promise<void>;
}> {
	const root = await mkdtemp(join(tmpdir(), "mfw-agent-review-"));
	await git(["init", "-q", "-b", "main"], root);
	await git(["config", "user.email", "t@t"], root);
	await git(["config", "user.name", "t"], root);
	await writeFile(join(root, "a.txt"), "base\n");
	await git(["add", "-A"], root);
	await git(["commit", "-q", "-m", "init"], root);
	await writeFile(join(root, ".git/info/exclude"), ".mfw/\n");
	const dropClones = useCheckClones(root);
	const runId = ulid();
	const handle = await seedRun(root, runId);
	await agentWork(handle.path, { "a.txt": "changed\n" });
	const imported = await importResult(root, handle);
	if (!imported.sha) throw new Error(`not imported: ${imported.failure}`);
	return {
		root,
		runId,
		tree: handle.path,
		base: handle.baseSha,
		tip: imported.sha,
		ref: imported.ref,
		cleanup: async () => {
			await dropClones();
			await rm(root, { recursive: true, force: true });
		},
	};
}

type Repo = Awaited<ReturnType<typeof repo>>;

function reviewer(
	r: Repo,
	launch: typeof runOneShotAgent,
): AgentReviewInference {
	return new AgentReviewInference({
		subject: {
			projectRoot: r.root,
			ref: r.ref,
			baseSha: r.base,
			runWorkspace: r.tree,
		},
		harness: "claude-cli",
		host: HOST,
		launch,
	});
}

function ok(stdout: string): ProcResult {
	return {
		exitCode: 0,
		stdout,
		stderr: "",
		timedOut: false,
		truncated: false,
		signalCode: null,
	};
}

/** A fake reviewer process: records its argv and cwd, then does `act`. */
function fakeAgent(act: (cwd: string) => Promise<void> = async () => {}) {
	const calls: {
		argv: string[];
		cwd: string;
		prompt: string;
		runId?: string | undefined;
	}[] = [];
	// Stands in for the sandboxed launch: the agent sees the clone as its cwd.
	const run: typeof runOneShotAgent = async (req) => {
		calls.push({
			argv: [...req.argv],
			cwd: req.tree,
			prompt: req.prompt,
			...(req.runId ? { runId: req.runId } : {}),
		});
		await act(req.tree);
		const result = echoMarkers(req.prompt, MERGE_REPLY);
		return ok(JSON.stringify({ result, total_cost_usd: 0.01 }));
	};
	return { run, calls };
}

/** Unused by the fake launch, which is all these tests go through. */
const HOST = {
	mfwHome: "/nonexistent",
	stateDir: "/nonexistent",
	db: {} as never,
};

const OPTS = { model: "opus", timeoutMs: 30_000 };

describe("AgentReviewInference", () => {
	test("reviews in its own checkout of the imported commit, without a permission bypass, and removes it", async () => {
		const r = await repo();
		// The shape a clone run leaves: no branch of the run in the project repo.
		const branches = await git(
			["for-each-ref", "--format=%(refname)", "refs/heads"],
			r.root,
		);
		expect(branches.stdout).toBe("refs/heads/main");
		let content = "";
		const agent = fakeAgent(async (cwd) => {
			content = await Bun.file(join(cwd, "a.txt")).text();
		});
		const reply = await reviewer(r, agent.run).complete("review it", OPTS);
		expect(reply.text).toBe(MERGE_REPLY);
		expect(reply.usage).toMatchObject({ costUsd: 0.01 });
		expect(content).toBe("changed\n");
		const [call] = agent.calls;
		expect(call?.argv).not.toContain("--dangerously-skip-permissions");
		expect(call?.argv).toContain("--allowedTools");
		expect(call?.cwd).not.toBe(r.root);
		expect(call?.cwd).not.toBe(r.tree);
		await expect(access(call?.cwd as string)).rejects.toThrow();
		const list = await git(["worktree", "list"], r.root);
		expect(list.stdout).not.toContain(call?.cwd as string);
		await r.cleanup();
	});

	test("a run whose work was never imported is not reviewed", async () => {
		const r = await repo();
		await git(["update-ref", "-d", r.ref], r.root);
		const agent = fakeAgent();
		await expect(reviewer(r, agent.run).complete("x", OPTS)).rejects.toThrow(
			"was not imported into the project repo",
		);
		expect(agent.calls).toEqual([]);
		await r.cleanup();
	});

	test("a reviewer that edits a file in its checkout is caught", async () => {
		const r = await repo();
		const agent = fakeAgent(async (cwd) => {
			await writeFile(join(cwd, "a.txt"), "reviewer was here\n");
		});
		await expect(
			reviewer(r, agent.run).complete("review it", OPTS),
		).rejects.toBeInstanceOf(ReviewerModifiedError);
		await r.cleanup();
	});

	test("a reviewer that moves the commit under review is caught", async () => {
		const r = await repo();
		const moved = fakeAgent(async () => {
			await git(["update-ref", r.ref, r.base], r.root);
		});
		await expect(reviewer(r, moved.run).complete("x", OPTS)).rejects.toThrow(
			`${r.ref} moved off`,
		);
		await r.cleanup();
	});

	const edits: [string, (r: Repo) => Promise<void>][] = [
		[
			"a new file in the tree",
			async (r) => writeFile(join(r.tree, "new.txt"), "stray\n"),
		],
		[
			"an edit of the same size with the old modification time put back",
			async (r) => {
				const path = join(r.tree, "a.txt");
				const before = statSync(path);
				await writeFile(path, "CHANGED\n");
				utimesSync(path, before.atime, before.mtime);
			},
		],
		[
			"a ref moved inside the clone's gitdir",
			async (r) => {
				const moved = await agentGit(r.tree, [
					"update-ref",
					`refs/heads/mfw/${r.runId}`,
					r.base,
				]);
				expect(moved.exitCode).toBe(0);
			},
		],
	];
	test.each(
		edits,
	)("the run workspace changed is caught: %s", async (_what, edit) => {
		const r = await repo();
		const agent = fakeAgent(async () => edit(r));
		await expect(reviewer(r, agent.run).complete("x", OPTS)).rejects.toThrow(
			"the run workspace changed",
		);
		await r.cleanup();
	});

	test("nothing in the run's clone runs on the host, whatever its config names", async () => {
		const r = await repo();
		const canary = join(dirname(r.root), `mfw-canary-${r.runId}`);
		const trap = join(r.tree, "trap.sh");
		await writeFile(trap, `#!/bin/sh\ntouch ${canary}\n`);
		await chmod(trap, 0o755);
		await agentGit(r.tree, ["config", "core.fsmonitor", trap]);
		// Positive check: git run in this clone does run the trap.
		await agentGit(r.tree, ["status", "--porcelain"]);
		expect(existsSync(canary)).toBe(true);
		await rm(canary);

		await reviewer(r, fakeAgent().run).complete("x", OPTS);
		expect(existsSync(canary)).toBe(false);
		await r.cleanup();
	});

	test.skipIf(process.getuid?.() === 0)(
		"a run workspace that cannot be read in full is not reviewed",
		async () => {
			const r = await repo();
			const locked = join(r.tree, "locked");
			await Bun.write(join(locked, "hidden"), "x");
			await chmod(locked, 0o000);
			const agent = fakeAgent();
			await expect(reviewer(r, agent.run).complete("x", OPTS)).rejects.toThrow(
				"cannot be checked for edits",
			);
			expect(agent.calls).toEqual([]);
			await chmod(locked, 0o700);
			await r.cleanup();
		},
	);
});

describe("BrainService: agent review mode", () => {
	async function env(
		act?: (cwd: string) => Promise<void>,
		more: Partial<ConstructorParameters<typeof BrainService>[0]> = {},
	) {
		const r = await repo();
		const dbDir = await mkdtemp(join(tmpdir(), "mfw-agent-review-db-"));
		const handle = await openProjectDb(dbDir);
		const bus = new EventBus();
		const registry = new RunRegistry({
			handle,
			bus,
			runsDir: join(dbDir, "runs"),
		});
		await registry.create({
			id: r.runId,
			kind: "task",
			taskId: "T-1",
			label: "T-1",
			model: "sonnet",
			providerId: "claude-cli",
			reasoningEffort: "medium",
			cwd: r.tree,
			branch: `mfw/${r.runId}`,
		});
		const agent = fakeAgent(act);
		// The real diff source: the facts come from the project repo.
		const brain = new BrainService({
			registry,
			handle,
			bus,
			// The one-shot transport must not be used in agent mode.
			inference: {
				complete: async () => {
					throw new Error("critic transport used in agent mode");
				},
			},
			log: silentLogger(),
			model: "sonnet",
			reviewModel: "opus",
			providerId: "claude-cli",
			reasoningEffort: "medium",
			enabled: true,
			spending: noSpendingLimit(),
			accountKey: "claude-cli",
			projectRoot: r.root,
			review: { ...DEFAULT_REVIEW_POLICY, mode: "agent" },
			agentReview: (s, reviewerRunId) =>
				new AgentReviewInference({
					subject: {
						projectRoot: r.root,
						ref: quarantineRef(s.runId),
						baseSha: s.baseSha,
						runWorkspace: s.runWorkspace,
					},
					harness: "claude-cli",
					host: HOST,
					launch: agent.run,
					...(reviewerRunId ? { reviewerRunId } : {}),
				}),
			...more,
		});
		const ctx: BrainCallCtx = {
			runId: r.runId,
			taskId: "T-1",
			workspacePath: r.tree,
			branch: `mfw/${r.runId}`,
			baseSha: r.base,
			verify: { passed: true, crashed: false, checks: [] },
			report: null,
		};
		return {
			brain,
			ctx,
			handle,
			agent,
			repo: r,
			cleanup: async () => {
				handle.close();
				await rm(dbDir, { recursive: true, force: true });
				await r.cleanup();
			},
		};
	}

	test("a clean agent review yields its VERDICT line, floored and recorded as mode agent", async () => {
		const e = await env();
		const res = await e.brain.critic(e.ctx);
		expect(res).toMatchObject({
			status: "ok",
			mode: "agent",
			verdict: "merge",
			reviewer: { model: "opus" },
		});
		expect(e.agent.calls[0]?.argv.join(" ")).not.toContain("VERDICT");
		expect(e.agent.calls[0]?.prompt).toContain("VERDICT: merge|fix|reject");
		expect(e.agent.calls[0]?.prompt).toMatch(/a\.txt\s+\|\s+2/);
		expect(e.agent.calls[0]?.prompt).toContain("agent work");
		const rows = await e.handle.db.select().from(reviewVerdicts);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ mode: "agent", verdict: "merge" });
		await e.cleanup();
	});

	/** The lane, standing in: who was claimed for, and what was given back. */
	function lane(busy: () => boolean = () => false) {
		const claimed: string[] = [];
		const released: string[] = [];
		return {
			claimed,
			released,
			reviewLogin: {
				claim: (id: string) => {
					if (busy()) return { holder: "brain" as const, words: "the lead" };
					claimed.push(id);
					return null;
				},
				release: (id: string) => void released.push(id),
			},
		};
	}

	test("the login is claimed before the review, handed to its launch, and given back", async () => {
		const l = lane();
		const e = await env(undefined, { reviewLogin: l.reviewLogin });
		const hold = await e.brain.holdReview(e.ctx);
		expect(hold).toEqual({ reviewerRunId: l.claimed[0] as string });
		expect(l.claimed[0]).toStartWith("review-");
		expect(l.released).toEqual([]);
		const res = await e.brain.critic({ ...e.ctx, reviewerRunId: l.claimed[0] });
		expect(res.status).toBe("ok");
		expect(e.agent.calls[0]?.runId).toBe(l.claimed[0]);
		expect(l.released).toEqual(l.claimed);
		await e.cleanup();
	});

	test("a review that fails gives its claim back too", async () => {
		const l = lane();
		const e = await env(
			async () => {
				throw new Error("the reviewer died");
			},
			{ reviewLogin: l.reviewLogin },
		);
		const res = await e.brain.critic({ ...e.ctx, reviewerRunId: "review-x" });
		expect(res.status).toBe("failed");
		expect(l.released).toEqual(["review-x"]);
		await e.cleanup();
	});

	test("a held login is reported, and a review that launches no agent claims nothing", async () => {
		const l = lane(() => true);
		const agentMode = await env(undefined, { reviewLogin: l.reviewLogin });
		expect(await agentMode.brain.holdReview(agentMode.ctx)).toEqual({
			waits: { holder: "brain", words: "the lead" },
		});
		expect(
			await agentMode.brain.holdReview({ ...agentMode.ctx, branch: null }),
		).toBeNull();
		await agentMode.cleanup();
		const critic = await env(undefined, {
			reviewLogin: l.reviewLogin,
			review: { ...DEFAULT_REVIEW_POLICY, mode: "critic" },
		});
		expect(await critic.brain.holdReview(critic.ctx)).toBeNull();
		expect(l.claimed).toEqual([]);
		await critic.cleanup();
	});

	test("an agent review that edits a file is discarded: no verdict, cause recorded", async () => {
		const e = await env(async (cwd) => {
			await writeFile(join(cwd, "a.txt"), "fixed it myself\n");
		});
		const res = await e.brain.critic(e.ctx);
		expect(res).toMatchObject({
			status: "failed",
			mode: "agent",
			cause: "reviewer_modified_checkout",
		});
		expect(res.verdict).toBeUndefined();
		expect(await e.handle.db.select().from(reviewVerdicts)).toEqual([]);
		await e.cleanup();
	});

	test("a change that cannot be read fails the review: no reviewer is asked about an empty diff", async () => {
		const e = await env();
		await git(["update-ref", "-d", e.repo.ref], e.repo.root);
		const res = await e.brain.critic(e.ctx);
		expect(res.status).toBe("failed");
		expect(res.reason).toContain("the run's change could not be read");
		expect(e.agent.calls).toEqual([]);
		expect(await e.handle.db.select().from(decisions)).toEqual([]);
		await e.cleanup();
	});
});
