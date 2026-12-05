import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import type { ProjectBaseline, TaskBaseline } from "../src/checks-baseline.ts";
import type { ApprovalTask, MergeApproval } from "../src/merge-approval.ts";
import type { MergeQueueDeps } from "../src/merge-queue.ts";
import type { RunChecks } from "../src/run-checks.ts";

/**
 * Everything the landing decision can read, and how each is treated. The merge
 * queue is given the approval's snapshot to check with and this list of live
 * reads. Adding a dependency, a field of the task, a module, a table or a
 * stored key to it fails here until someone says, in this list and in the
 * threat model's table, whether it is kept with the approval, cancels it, or
 * is live on purpose.
 */

type Treatment =
	/** Kept with the approval or the job; the landing uses the kept value. */
	| "snapshot"
	/** Compared with what the approval accepted; a difference withdraws it. */
	| "cancels"
	/** Read as it is at landing, for the reason the threat model gives. */
	| "live"
	/** Where results go, or plumbing: it decides nothing about what lands. */
	| "output";

const DEPS = {
	handle: "cancels",
	bus: "output",
	projectRoot: "live",
	log: "output",
	// The clock a refused landing's next try is timed by: when, never what.
	now: "live",
	ledger: "output",
	envProtectedPaths: "live",
	approvalTask: "cancels",
	boardTrusted: "live",
	checkPolicy: "cancels",
	onCancelled: "output",
	reverify: "snapshot",
	verifyMerge: "snapshot",
	rebaseClone: "live",
	onMerged: "output",
	onChecksHeld: "output",
	onParked: "output",
	reclaimTask: "output",
	sendTaskToReady: "output",
	onLandedPaths: "output",
	push: "live",
	landingRoot: "live",
	selfRepairMainRed: "live",
	ownerRequires: "output",
	// This machine's records of whose repository a job's run is: they only hold
	// a job back, or keep its rebase out of another repository's folder.
	heldElsewhere: "live",
	ownRunPath: "live",
	onStranded: "output",
} as const satisfies Record<keyof MergeQueueDeps, Treatment>;

/** What the queue learns of the task. */
const TASK_FIELDS = {
	status: "cancels",
	claimedByGroupId: "cancels",
	card: "cancels",
	substance: "cancels",
	checks: "snapshot",
	// Compared with the run's record when a job is queued without a person.
	taskPlan: "cancels",
} as const satisfies Record<keyof ApprovalTask, Treatment>;

/** What an approval keeps. */
const APPROVAL_FIELDS = {
	by: "snapshot",
	runId: "snapshot",
	commit: "snapshot",
	verified: "snapshot",
	at: "output",
	card: "cancels",
	substance: "cancels",
	checks: "snapshot",
	policies: "cancels",
	// Set only by an owner's approval that named the checks.
	ownerReviewed: "snapshot",
	// Set only by a person's pick on a task waiting in review: where the task
	// may wait. It lifts no rule of an unattended landing.
	waitsInReview: "snapshot",
} as const satisfies Record<keyof MergeApproval, Treatment>;

/** What a run keeps of the checks it was judged by: shown, never judged. */
const RUN_CHECK_FIELDS = {
	at: "output",
	task: "output",
	started: "output",
	verified: "output",
} as const satisfies Record<keyof RunChecks, Treatment>;

/** The floor of a task's checks the owner accepted. */
const TASK_BASELINE_FIELDS = {
	required: "snapshot",
	unvouched: "snapshot",
	history: "output",
	unreadable: "cancels",
} as const satisfies Record<keyof TaskBaseline, Treatment>;

/** What the owner last accepted of the project's checks. */
const PROJECT_BASELINE_FIELDS = {
	checks: "output",
	digest: "cancels",
	changes: "output",
} as const satisfies Record<keyof ProjectBaseline, Treatment>;

/** The modules the queue may use. A new one is a new way to read something. */
const QUEUE_IMPORTS = [
	"@mfw/db/client",
	"@mfw/db/eventlog",
	"@mfw/db/ids",
	"@mfw/db/schema",
	"drizzle-orm",
	// Pure: the one rule every landing without a click passes.
	// Who may move what is accepted: asked of the caller, never of the landing.
	"./auth/actor.ts",
	"./automatic-landing.ts",
	"./board-layout.ts",
	"./card-ledger.ts",
	// An error class and nothing else: how the queue refuses a job for a commit
	// the person was not shown.
	"./change-not-approvable.ts",
	"./check-policy.ts",
	"./git.ts",
	// Which attempt of a group may land, from the host's own records of picks,
	// jobs, runs and moves (held to its own list below).
	"./group-pick.ts",
	"./host-git/fetch.ts",
	"./host-git/landing.ts",
	// A test of a path alone: whether a job's workspace is a run's clone, where
	// the host runs no git. It can only keep a rebase from happening.
	"./host-git/legacy-guard.ts",
	"./host-git/push.ts",
	"./host-git/repo-config.ts",
	// The host's record of landings that keep failing: it decides when one is
	// tried again, and nothing about what lands (held to its own list below).
	"./landing-block.ts",
	"./landing-checks.ts",
	"./landing-gate.ts",
	"./lead/plain-errors.ts",
	// Pure, and imports nothing: what a red branch still lets merge, from the
	// `main_red` row and the setting the queue already holds. One rule, said by
	// the notes too.
	"./lead/red-hold.ts",
	"./log.ts",
	"./maintenance.ts",
	"./merge-approval.ts",
	"./merge-gate.ts",
	// What holds merges, as the host records it (held to its own list below).
	"./merge-holds.ts",
	// The owner's pick or approval the task waits on, from the host's own record:
	// it can only make a landing wait for them (held to its own list below).
	"./owner-decision.ts",
	// Pure: the owner's baseline, and a run's record against it.
	"./checks-baseline.ts",
	"./checks-on-main.ts",
	"./run-checks.ts",
	// Pure helpers over one command (`planWithout`, `stopKey`): what the owner's
	// own stop of a check takes out of the accepted checks and the waiting
	// approvals. No landing decision reads the record it also keeps.
	"./stopped-checks.ts",
	// Types only.
	"./tasks/types.ts",
	// An error class and nothing else: how the queue knows a card it was told
	// of cannot be read.
	"./unreadable-card.ts",
];

/** The database rows the queue reads, by table and by `engine_kv` key.
 *  `events` only says how a run left `merging` is closed: nothing is merged. */
const QUEUE_TABLES = [
	"brainActions",
	"engineKv",
	"events",
	"mergeJobs",
	"runs",
];
const QUEUE_KEYS = [
	"PUSH_REFUSED_KEY",
	"hostMergeApprovalKey(job.runId)",
	"PROJECT_BASELINE_KEY",
	"key",
	"landingKey(job.runId)",
	"landingKey(runId)",
	"mergeApprovalKey(job.runId)",
	"mergeApprovalKey(runId)",
	"runChecksKey(runId)",
	"taskBaselineKey(taskId)",
	// Why a queued job waits for the owner, and what it was judged on; a screen
	// is told it by the same read.
	"waitKeyOf(job.runId)",
];

/**
 * Every other way the queue names a stored key. A read by pattern, range or
 * list is a read of rows nobody classified, so each is written out in full.
 */
const OTHER_KEY_USES = [
	"inArray(engineKv.key, [hostMergeApprovalKey(job.runId),mergeApprovalKey(job.runId),])",
	// A delete, when a landing is closed: its record and what passed on it.
	"inArray(engineKv.key, [landingKey(job.runId),passedOnKey(job.runId),])",
	// biome-ignore lint/suspicious/noTemplateCurlyInString: the source text matched
	'like(engineKv.key, `${landingKey("")}%`)',
	"target: engineKv.key",
];

/** The git commands the queue runs. None of them reads a file's content. */
const QUEUE_GIT = [
	"config",
	"diff",
	"diff-tree",
	"merge",
	"merge-base",
	"rebase",
	"remote",
	"rev-list",
	"rev-parse",
	"symbolic-ref",
	"update-ref",
];

/**
 * Every module of the daemon that reads a file's content, or an object's, out
 * of git. A new one is a new way for a decision to depend on what a commit
 * holds: say here what it is, and whether a landing asks it.
 */
const GIT_CONTENT_READERS: Record<string, string> = {
	"commit-links.ts":
		"landing: the targets of the commit's links, followed to say what a merge or an approval covers",
	"containment/check-gate.ts":
		"landing: compares a check's entry point with the base it must match",
	"containment/dev-env-sources.ts": "the approved dev environment's files",
	"host-git/inspect.ts": "reading a run's untrusted result at import",
	// These three name subcommands by what may be done with them; none reads
	// content of its own accord.
	"git.ts": "which subcommands go into a repository inside the work tree",
	"host-git/runner.ts": "which subcommands and options the strict runner takes",
	"host-git/seal-listing.ts": "which answers of git must fail loudly",
	"host-git/submodules.ts": "submodule pins of an imported result",
	"merge-gate.ts":
		"landing: the host-executed files a merge commit changes, for the owner's card",
	"repo-view.ts": "the repository screens",
	// Asked before a job is made (the approved commit and what was shown of it),
	// never by the landing itself.
	"run-change.ts": "a run's change, as the review and the reviewer read it",
	"run-workspace/clone-impl.ts": "preparing and importing a run's clone",
	"run-workspace/rebase-clone.ts": "landing: the scratch rebase",
	"run-workspace/seed.ts": "preparing a run's clone",
	"run-workspace/verifier-clone.ts": "preparing a check's clone",
	"workspace.ts": "the workspace diff screen",
};

const VERIFY_IMPORTS = [
	"./landing-checks.ts",
	"./merge-queue.ts",
	"./run-workspace/factory.ts",
	"./verification-coordinator.ts",
	"./verifier.ts",
];

const root = join(import.meta.dir, "../../..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const parse = (path: string) =>
	ts.createSourceFile(path, read(path), ts.ScriptTarget.Latest, true);

function walk(node: ts.Node, visit: (node: ts.Node) => void): void {
	visit(node);
	node.forEachChild((child) => walk(child, visit));
}

function collect(path: string, pick: (node: ts.Node) => string | null) {
	const found = new Set<string>();
	walk(parse(path), (node) => {
		const value = pick(node);
		if (value !== null) found.add(value);
	});
	return [...found].sort();
}

const importsOf = (path: string) =>
	collect(path, (node) =>
		(ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
		node.moduleSpecifier
			? (node.moduleSpecifier as ts.StringLiteral).text
			: ts.isCallExpression(node) &&
					node.expression.kind === ts.SyntaxKind.ImportKeyword
				? (node.arguments[0]?.getText() ?? "import()")
				: null,
	);

/** The members of an interface, or of a type written as an object. */
const membersOf = (path: string, name: string) =>
	collect(path, (node) => {
		if (!ts.isPropertySignature(node)) return null;
		const parent = node.parent;
		const owner = ts.isInterfaceDeclaration(parent)
			? parent
			: ts.isTypeAliasDeclaration(parent.parent)
				? parent.parent
				: null;
		return owner?.name.text === name ? node.name.getText() : null;
	});

/** Every occurrence in a file, repeats included. */
function every(path: string, pick: (node: ts.Node) => string | null) {
	const found: string[] = [];
	walk(parse(path), (node) => {
		const value = pick(node);
		if (value !== null) found.push(value);
	});
	return found;
}

const squash = (text: string) => text.replace(/\s*\n\s*/g, "");

/** How each `engineKv.key` that is not a plain `eq` is used. */
function otherKeyUses(path: string): string[] {
	return every(path, (node) => {
		if (
			!ts.isPropertyAccessExpression(node) ||
			node.getText() !== "engineKv.key"
		)
			return null;
		const parent = node.parent;
		if (ts.isPropertyAssignment(parent)) return squash(parent.getText());
		if (!ts.isCallExpression(parent)) return squash(parent.getText());
		return parent.expression.getText() === "eq"
			? null
			: squash(parent.getText());
	});
}

/** The first word of every git command a file runs; anything unreadable is named. */
const gitCommandsOf = (path: string) =>
	collect(path, (node) => {
		if (
			!ts.isCallExpression(node) ||
			!/^(git|gitOk|gitRaw|gitComplete|spawnGit)$/.test(
				node.expression.getText(),
			)
		)
			return null;
		const args = node.arguments[0];
		const first =
			args && ts.isArrayLiteralExpression(args) ? args.elements[0] : undefined;
		return first && ts.isStringLiteral(first)
			? first.text
			: `unreadable: ${squash(node.getText())}`;
	});

/** Whether a file builds a git command that prints a file's or object's content. */
const readsGitContent = (path: string) =>
	collect(path, (node) =>
		ts.isStringLiteral(node) &&
		(node.text === "show" || node.text === "cat-file") &&
		ts.isArrayLiteralExpression(node.parent)
			? node.text
			: null,
	).length > 0;

const QUEUE = "packages/daemon/src/merge-queue.ts";
const VERIFY = "packages/daemon/src/landing-verify.ts";

describe("what the landing decision reads", () => {
	test("every dependency of the queue is classified", () => {
		expect(membersOf(QUEUE, "MergeQueueDeps")).toEqual(
			Object.keys(DEPS).sort(),
		);
	});

	test("the queue is not handed the tasks, the config or the settings to ask", () => {
		expect(importsOf(QUEUE)).toEqual([...QUEUE_IMPORTS].sort());
		const text = read(QUEUE);
		for (const live of [
			"effectiveVerification",
			"loadConfig",
			"process.env",
			"readFile",
			".verification",
			"hasChecks",
		])
			expect([live, text.includes(live)]).toEqual([live, false]);
	});

	test("the queue reads these tables and these stored keys and no others", () => {
		const argumentOf = (callee: string, node: ts.Node) =>
			ts.isCallExpression(node) &&
			ts.isPropertyAccessExpression(node.expression) &&
			node.expression.name.text === callee
				? (node.arguments[0]?.getText() ?? null)
				: null;
		expect(
			collect(
				QUEUE,
				(node) => argumentOf("from", node) ?? argumentOf("leftJoin", node),
			),
		).toEqual(QUEUE_TABLES);
		expect(
			collect(QUEUE, (node) =>
				ts.isCallExpression(node) &&
				node.expression.getText() === "eq" &&
				node.arguments[0]?.getText() === "engineKv.key"
					? (node.arguments[1]?.getText() ?? null)
					: null,
			),
		).toEqual([...QUEUE_KEYS].sort());
	});

	test("what holds merges is read from the host's rows and the checkout's branch, and nothing else", () => {
		const holds = "packages/daemon/src/merge-holds.ts";
		expect(importsOf(holds)).toEqual([
			"./git.ts",
			"@mfw/db/client",
			"@mfw/db/schema",
			"drizzle-orm",
		]);
		expect(
			collect(holds, (node) =>
				ts.isCallExpression(node) &&
				ts.isPropertyAccessExpression(node.expression) &&
				node.expression.name.text === "from"
					? (node.arguments[0]?.getText() ?? null)
					: null,
			),
		).toEqual(["engineKv", "mergeJobs", "runs"]);
		expect(
			collect(holds, (node) =>
				ts.isCallExpression(node) && node.expression.getText() === "valueAt"
					? (node.arguments[1]?.getText() ?? null)
					: null,
			),
		).toEqual(["BRANCH_KEY", "RED_KEY"]);
		expect(gitCommandsOf(holds)).toEqual(["symbolic-ref"]);
		expect(readsGitContent(holds)).toBe(false);
	});

	// Read from the host's own database alone: no card, repository or setting
	// can make another attempt the picked one.
	test("which attempt of a group may land is read from the host's records, and nothing else", () => {
		const pick = "packages/daemon/src/group-pick.ts";
		expect(importsOf(pick)).toEqual([
			"./lead/plain-errors.ts",
			"./merge-approval.ts",
			"@mfw/core/types",
			"@mfw/db/client",
			"@mfw/db/eventlog",
			"@mfw/db/schema",
			"drizzle-orm",
		]);
		expect(
			collect(pick, (node) =>
				ts.isCallExpression(node) &&
				ts.isPropertyAccessExpression(node.expression) &&
				node.expression.name.text === "from"
					? (node.arguments[0]?.getText() ?? null)
					: null,
			),
		).toEqual(["events", "mergeJobs", "runGroups", "runs"]);
		expect(gitCommandsOf(pick)).toEqual([]);
		expect(readsGitContent(pick)).toBe(false);
	});

	test("which decision of the owner's a landing waits on is read from the host's records, and nothing else", () => {
		const decision = "packages/daemon/src/owner-decision.ts";
		// `owner-authority.ts` says which cards a yes sends to land; at boot the
		// module reads the owner's answered cards to adopt what an earlier version
		// left unrecorded. Neither is read by a landing: what a landing waits on is
		// the one record each task keeps.
		expect(importsOf(decision)).toEqual([
			"./group-pick.ts",
			"./merge-approval.ts",
			"./owner-authority.ts",
			"@mfw/db/client",
			"@mfw/db/eventlog",
			"@mfw/db/schema",
			"drizzle-orm",
		]);
		expect(
			collect(decision, (node) =>
				ts.isCallExpression(node) &&
				ts.isPropertyAccessExpression(node.expression) &&
				node.expression.name.text === "from"
					? (node.arguments[0]?.getText() ?? null)
					: null,
			),
		).toEqual([
			"brainActions",
			"decisions",
			"engineKv",
			"events",
			"mergeJobs",
			"runGroups",
			"runs",
		]);
		// One row for a task by its own key; the list of them by their prefix.
		expect(
			[...new Set(otherKeyUses(decision))].map((use) => use.trim()).sort(),
		).toEqual([
			// biome-ignore lint/suspicious/noTemplateCurlyInString: the source text matched
			"like(engineKv.key, `${PREFIX}%`)",
			"target: engineKv.key",
		]);
		expect(
			collect(decision, (node) =>
				ts.isCallExpression(node) &&
				node.expression.getText() === "eq" &&
				node.arguments[0]?.getText() === "engineKv.key"
					? (node.arguments[1]?.getText() ?? null)
					: null,
			),
		).toEqual(["keyOf(taskId)", "mergeApprovalKey(job.runId)"]);
		expect(gitCommandsOf(decision)).toEqual([]);
		expect(readsGitContent(decision)).toBe(false);
	});

	// Its `status` reads the files of the folder, to tell whether anything
	// changed since git refused; none of it reaches what lands.
	test("when a refused landing is tried again is read from its record and the folder's state, and nothing else", () => {
		const block = "packages/daemon/src/landing-block.ts";
		expect(importsOf(block)).toEqual([
			"./git.ts",
			"@mfw/db/client",
			"@mfw/db/schema",
			"drizzle-orm",
			"node:crypto",
			"node:fs",
			"node:path",
		]);
		expect(
			collect(block, (node) =>
				ts.isCallExpression(node) &&
				ts.isPropertyAccessExpression(node.expression) &&
				node.expression.name.text === "from"
					? (node.arguments[0]?.getText() ?? null)
					: null,
			),
		).toEqual(["engineKv", "mergeJobs"]);
		expect(
			collect(block, (node) =>
				ts.isCallExpression(node) && node.expression.getText() === "answer"
					? ((
							node.arguments[0] as ts.ArrayLiteralExpression
						).elements[0]?.getText() ?? null)
					: null,
			),
		).toEqual(['"rev-parse"', '"status"']);
		expect(readsGitContent(block)).toBe(false);
	});

	test("every field of the task, the approval and the run's record is classified", () => {
		const approval = "packages/daemon/src/merge-approval.ts";
		expect(membersOf(approval, "ApprovalTask")).toEqual(
			Object.keys(TASK_FIELDS).sort(),
		);
		expect(membersOf(approval, "MergeApproval")).toEqual(
			Object.keys(APPROVAL_FIELDS).sort(),
		);
		expect(membersOf("packages/daemon/src/run-checks.ts", "RunChecks")).toEqual(
			Object.keys(RUN_CHECK_FIELDS).sort(),
		);
		const baseline = "packages/daemon/src/checks-baseline.ts";
		expect(membersOf(baseline, "TaskBaseline")).toEqual(
			Object.keys(TASK_BASELINE_FIELDS).sort(),
		);
		// The nested shape of `previous` has members of its own.
		for (const field of Object.keys(PROJECT_BASELINE_FIELDS))
			expect(membersOf(baseline, "ProjectBaseline")).toContain(field);
	});

	test("no stored key is read by pattern, range or list but the ones written here", () => {
		expect([...new Set(otherKeyUses(QUEUE))].sort()).toEqual(
			[...OTHER_KEY_USES].sort(),
		);
		// Once each, apart from the upserts' conflict targets.
		for (const use of OTHER_KEY_USES.filter((u) => !u.startsWith("target")))
			expect([
				use,
				otherKeyUses(QUEUE).filter((u) => u === use).length,
			]).toEqual([use, 1]);
		// No read of the whole table, and no SQL written by hand.
		const text = squash(read(QUEUE));
		expect(text.match(/\.from\(engineKv\)(?!\.where\()/g)).toBeNull();
		expect(text.includes("sql`")).toBe(false);
	});

	test("the queue runs only these git commands, none of which reads content", () => {
		expect(gitCommandsOf(QUEUE)).toEqual(QUEUE_GIT);
	});

	test("every module that reads content out of git is listed", () => {
		const base = "packages/daemon/src";
		const found = [...new Bun.Glob("**/*.ts").scanSync(join(root, base))]
			.filter((file) => readsGitContent(`${base}/${file}`))
			.sort();
		expect(found).toEqual(Object.keys(GIT_CONTENT_READERS).sort());
	});

	test("the checks are run from the snapshot alone", () => {
		expect(importsOf(VERIFY)).toEqual([...VERIFY_IMPORTS].sort());
		const text = read(VERIFY);
		for (const live of ["effectiveVerification", ".verification(", "cfg."])
			expect([live, text.includes(live)]).toEqual([live, false]);
		expect(membersOf(VERIFY, "LandingVerifyDeps")).toEqual([
			"projectRoot",
			"runOf",
			"verification",
		]);
	});

	test("production wires the queue's checks from that module and nowhere else", () => {
		const wiring: string[] = [];
		walk(parse("packages/daemon/src/boot.ts"), (node) => {
			if (
				!ts.isNewExpression(node) ||
				node.expression.getText() !== "MergeQueue"
			)
				return;
			const deps = node.arguments?.[0] as ts.ObjectLiteralExpression;
			for (const property of deps.properties) {
				if (ts.isSpreadAssignment(property)) {
					const spread = property.expression.getText().replace(/\s+/g, " ");
					wiring.push(
						spread.startsWith("landingVerification(")
							? spread
							: `...${spread.includes("rebaseClone") ? "rebaseClone" : spread}`,
					);
				} else wiring.push(property.name.getText());
			}
		});
		expect(wiring).toContain(
			"landingVerification({ projectRoot: root, runOf: (runId) => registry.get(runId), verification, })",
		);
		const named = wiring.filter((w) => !w.startsWith("landingVerification("));
		expect(named).not.toContain("reverify");
		expect(named).not.toContain("verifyMerge");
		for (const name of named)
			expect([name, name === "...rebaseClone" || name in DEPS]).toEqual([
				name,
				true,
			]);
	});

	test("the threat model's table names every one of them", () => {
		const doc = read("docs/threat-model.md");
		const table = doc.slice(doc.indexOf("### What the landing reads"));
		for (const name of [
			...Object.keys(DEPS),
			...Object.keys(TASK_FIELDS),
			...Object.keys(APPROVAL_FIELDS),
			...Object.keys(RUN_CHECK_FIELDS),
			...Object.keys(TASK_BASELINE_FIELDS),
			...Object.keys(PROJECT_BASELINE_FIELDS),
		])
			expect([name, table.includes(`\`${name}\``)]).toEqual([name, true]);
	});
});
