import { createHash, randomUUID } from "node:crypto";
import { lstat, readdir, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { assertModelId } from "@mfw/core/model-id";
import type { ProjectDb } from "@mfw/db/client";
import type {
	InferenceClient,
	InferenceOpts,
	InferenceReply,
} from "./brain.ts";
import { claudeEnvelopeUsage } from "./brain.ts";
import type { LauncherSteps } from "./containment/agent-launch.ts";
import { runOneShotAgent } from "./containment/oneshot-agent.ts";
import { git } from "./git.ts";
import type { ProcResult } from "./proc.ts";
import { createRoleClone } from "./run-workspace/role-clone.ts";
import { SandboxUnavailableError } from "./sandbox.ts";

/**
 * Agent review: a reviewer agent that can read code and run commands, in its
 * own private copy of the run's imported result.
 *
 * It must not change the work it judges, and we never trust it to say so. The
 * copy is mounted read-only in the `reviewer` role, through the same probe,
 * attestation and single-use gate as every launch (`containment/role-profiles`).
 * Before it starts we record the commit under review and the run workspace's
 * files; afterwards both must be unchanged. Any difference throws
 * `ReviewerModifiedError` and the verdict is discarded (the task goes to a
 * human).
 *
 * The run workspace is agent-written, so the host never runs git there. Its
 * state is read from the filesystem alone: no content is read, no link is
 * followed and nothing in it runs.
 */

export class ReviewerModifiedError extends Error {
	constructor(readonly changes: string[]) {
		super(`the reviewer modified what it was reviewing: ${changes.join("; ")}`);
		this.name = "ReviewerModifiedError";
	}
}

export interface AgentReviewSubject {
	projectRoot: string;
	/** The ref in the project repo that holds the work under review. */
	ref: string;
	/** The commit the run started from; the reviewer's copy holds it too. */
	baseSha: string | null;
	/** The run's own tree, checked for edits too; null when it has none. */
	runWorkspace: string | null;
}

export interface AgentReviewOpts {
	subject: AgentReviewSubject;
	harness: "claude-cli" | "codex-cli";
	bin?: string;
	/** The name the Codex login was claimed under for this review. */
	reviewerRunId?: string;
	/** What the reviewer role needs from the host. */
	host?: { mfwHome: string; stateDir: string; db: ProjectDb };
	/** Test seam: the sandboxed launch. There is no unsandboxed path. */
	launch?: typeof runOneShotAgent;
	/** Test seam: the launcher's host steps. */
	steps?: LauncherSteps;
}

const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

/** Past this many entries a tree is not fingerprinted, so it is not reviewed. */
const MAX_STATE_ENTRIES = 2_000_000;

/**
 * Every entry at and below each of `roots`, as one comparable digest: the name,
 * type and mode, inode, size and both times. Names are bytes, links are never
 * followed and no file is opened. A root that does not exist is recorded as
 * absent. Anything that cannot be read in full throws, so a state that was only
 * partly seen never compares as unchanged.
 */
export async function fileState(
	roots: readonly string[],
	maxEntries = MAX_STATE_ENTRIES,
): Promise<string> {
	const hash = createHash("sha256");
	const slash = Buffer.from("/");
	let seen = 0;
	const visit = async (path: Buffer): Promise<void> => {
		const st = await lstat(path, { bigint: true });
		hash.update(path);
		hash.update(
			`\0${st.mode}\0${st.ino}\0${st.size}\0${st.mtimeNs}\0${st.ctimeNs}\0`,
		);
		if (!st.isDirectory()) return;
		const names = await readdir(path, { encoding: "buffer" });
		seen += names.length;
		if (seen > maxEntries) {
			throw new Error(`more than ${maxEntries} files`);
		}
		for (const name of names.sort(Buffer.compare)) {
			await visit(Buffer.concat([path, slash, name]));
		}
	};
	for (const root of roots) {
		const exists = await lstat(root).then(
			() => true,
			(e: NodeJS.ErrnoException) => {
				if (e.code === "ENOENT") return false;
				throw e;
			},
		);
		if (exists) await visit(Buffer.from(root));
		else hash.update(`${root}\0absent\0`);
	}
	return hash.digest("hex");
}

/**
 * The state of a run's workspace: its tree and the gitdir beside it. Null when
 * there is no tree to watch.
 */
export async function runWorkspaceState(
	tree: string,
	maxEntries?: number,
): Promise<string | null> {
	const present = await lstat(tree).then(
		() => true,
		(e: NodeJS.ErrnoException) => {
			if (e.code === "ENOENT") return false;
			throw e;
		},
	);
	if (!present) return null;
	// A clone's gitdir is the tree's sibling, so `git/` holds its refs.
	const gitDir = basename(tree) === "tree" ? [join(dirname(tree), "git")] : [];
	return fileState([tree, ...gitDir], maxEntries);
}

/** The commit `ref` names in the project repo, or null. */
async function commitOf(
	ref: string,
	projectRoot: string,
): Promise<string | null> {
	const r = await git(
		["rev-parse", "--verify", "-q", `${ref}^{commit}`],
		projectRoot,
	);
	return r.exitCode === 0 ? r.stdout.trim() : null;
}

export class AgentReviewInference implements InferenceClient {
	constructor(private readonly opts: AgentReviewOpts) {}

	async complete(prompt: string, opts: InferenceOpts): Promise<InferenceReply> {
		const { subject } = this.opts;
		const tip = await commitOf(subject.ref, subject.projectRoot);
		if (tip === null) {
			throw new Error(
				"the run's work was not imported into the project repo, so there is nothing to review",
			);
		}
		const runBefore = subject.runWorkspace
			? await runWorkspaceState(subject.runWorkspace).catch((e: unknown) => {
					throw new Error(
						`the run workspace cannot be checked for edits, so it is not reviewed: ${e instanceof Error ? e.message : String(e)}`,
					);
				})
			: null;
		return this.completeSandboxed(prompt, opts, tip, runBefore);
	}

	/** A private clone, read-only, in the attested reviewer role. */
	private async completeSandboxed(
		prompt: string,
		opts: InferenceOpts,
		tip: string,
		runBefore: string | null,
	): Promise<InferenceReply> {
		const { subject, host } = this.opts;
		if (!host) {
			throw new SandboxUnavailableError(
				"agent review has no sandbox host settings",
			);
		}
		const id = `review-${randomUUID()}`;
		const clone = await createRoleClone(
			subject.projectRoot,
			id,
			tip,
			subject.baseSha ? { alsoCommits: [subject.baseSha] } : {},
		);
		try {
			const treeBefore = await fileState([clone.tree]);
			const result = await (this.opts.launch ?? runOneShotAgent)({
				role: "reviewer",
				...(this.opts.reviewerRunId ? { runId: this.opts.reviewerRunId } : {}),
				cli: this.opts.harness === "codex-cli" ? "codex" : "claude",
				tree: clone.tree,
				projectRoot: subject.projectRoot,
				stateDir: host.stateDir,
				mfwHome: host.mfwHome,
				db: host.db,
				argv: this.stdinArgv(opts),
				prompt,
				timeoutMs: opts.timeoutMs,
				maxOutputBytes: MAX_OUTPUT_BYTES,
				...(opts.signal ? { signal: opts.signal } : {}),
				...(this.opts.steps ? { steps: this.opts.steps } : {}),
			});
			const reply = this.reply(result, opts);
			// The mount is read-only; this catches a sandbox that failed to make it so.
			const changes = await this.subjectChanges(tip, runBefore);
			// A checkout that can no longer be read in full counts as changed.
			if ((await fileState([clone.tree]).catch(() => null)) !== treeBefore) {
				changes.push("files changed in the review checkout");
			}
			if (changes.length > 0) throw new ReviewerModifiedError(changes);
			return reply;
		} finally {
			await rm(clone.root, { recursive: true, force: true }).catch(
				() => undefined,
			);
		}
	}

	/** What a reviewer must never move: the commit under review and the run's own workspace. */
	private async subjectChanges(
		tip: string,
		runBefore: string | null,
	): Promise<string[]> {
		const { subject } = this.opts;
		const changes: string[] = [];
		if ((await commitOf(subject.ref, subject.projectRoot)) !== tip)
			changes.push(`${subject.ref} moved off ${tip.slice(0, 12)}`);
		if (subject.runWorkspace && runBefore !== null) {
			const runAfter = await runWorkspaceState(subject.runWorkspace).catch(
				() => null,
			);
			if (runAfter !== runBefore) changes.push("the run workspace changed");
		}
		return changes;
	}

	/** The same command with the prompt on stdin, as the sandboxed launch sends it. */
	private stdinArgv(opts: InferenceOpts): string[] {
		const marker = "\0prompt";
		const argv = this.argv(marker, opts);
		const at = argv.indexOf(marker);
		if (this.opts.harness === "codex-cli") argv[at] = "-";
		else argv.splice(at, 1);
		return argv;
	}

	private argv(prompt: string, opts: InferenceOpts): string[] {
		assertModelId(opts.model);
		if (this.opts.harness === "codex-cli") {
			return [
				this.opts.bin ?? "codex",
				"exec",
				"--ephemeral",
				"--sandbox",
				"read-only",
				"--color",
				"never",
				"-m",
				opts.model,
				prompt,
			];
		}
		// No permission bypass: tools outside this list are denied in -p mode.
		return [
			this.opts.bin ?? "claude",
			"-p",
			prompt,
			"--model",
			opts.model,
			"--output-format",
			"json",
			"--allowedTools",
			"Read,Grep,Glob,Bash",
			"--strict-mcp-config",
			"--no-session-persistence",
		];
	}

	private reply(r: ProcResult, opts: InferenceOpts): InferenceReply {
		if (r.timedOut) throw new Error("agent reviewer timed out");
		if (opts.signal?.aborted) throw new Error("agent reviewer aborted");
		if (r.exitCode !== 0)
			throw new Error(
				`agent reviewer failed (${r.exitCode ?? "signal"}): ${
					r.stderr.trim().slice(-400) ||
					r.stdout.trim().slice(-400) ||
					"no output"
				}`,
			);
		if (this.opts.harness === "claude-cli") {
			try {
				const o = JSON.parse(r.stdout) as Record<string, unknown>;
				if (typeof o.result === "string") {
					const usage = claudeEnvelopeUsage(o);
					return Object.keys(usage).length > 0
						? { text: o.result, usage }
						: { text: o.result };
				}
			} catch {
				// best-effort: a non-JSON envelope is still usable raw text
			}
		}
		return { text: r.stdout };
	}
}
