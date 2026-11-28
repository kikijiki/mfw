import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent } from "@mfw/db/eventlog";
import { mergeJobs, runs } from "@mfw/db/schema";
import { boot } from "../src/boot.ts";
import { HostEvidence } from "../src/claims.ts";
import {
	guardWithRecords,
	latestEventSeq,
	ownerApprovalStamp,
} from "../src/claims-evidence.ts";
import { git, gitOk } from "../src/git.ts";
import { recordHumanAction } from "../src/human-actions.ts";
import { silentLogger } from "../src/log.ts";
import { leadMessage, pageText, UNCHECKED_LINE } from "../src/outward.ts";
import { OWNER } from "./support/owner.ts";

/**
 * The wiring `boot.ts` does: what each of its notification paths hands the
 * sink, and that it tells the claim guard where the repository is. A real
 * daemon with a real command sink; each path is entered through the dependency
 * boot gave the service that calls it.
 */

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	for (const c of cleanups.splice(0).reverse()) await c();
});

async function daemon() {
	const root = await mkdtemp(join(tmpdir(), "mfw-outward-repo-"));
	const home = await mkdtemp(join(tmpdir(), "mfw-outward-home-"));
	cleanups.push(
		() => rm(root, { recursive: true, force: true }),
		() => rm(home, { recursive: true, force: true }),
	);
	await git(["init", "-q", "-b", "main", "."], root);
	await git(["config", "user.email", "t@t"], root);
	await git(["config", "user.name", "t"], root);
	await writeFile(join(root, "app.ts"), "export const ok = true;\n");
	await git(["add", "-A"], root);
	await git(["commit", "-qm", "init"], root);
	const out = join(home, "sent.txt");
	const orchestrator = await boot({
		projects: [
			{
				name: "demo",
				root,
				notify: { command: `printf '%s\\n' "$MFW_NOTIFY_MESSAGE" >> ${out}` },
			},
		],
		mfwHome: home,
		autostart: false,
		log: silentLogger(),
	});
	cleanups.push(() => orchestrator.shutdown());
	const svc = orchestrator.list()[0];
	if (!svc) throw new Error("no project");
	return {
		root,
		svc,
		sent: async () =>
			(await readFile(out, "utf8").catch(() => "")).split("\n").filter(Boolean),
	};
}

/** The dependencies boot handed a service. */
const depsOf = <T>(service: unknown): T => (service as { deps: T }).deps;

interface BrainDeps {
	exec: {
		notifyHuman(input: {
			kind: string;
			title: string;
			body: string;
			message: unknown;
			taskIds: string[];
		}): Promise<void>;
	};
	notifyStuck(detail: { failures: number; error?: string }): Promise<unknown>;
}

interface QueueDeps {
	onMerged(job: { runId: string; taskId: string | null }): Promise<void>;
	onParked(
		job: { runId: string; taskId: string | null },
		reason: string,
		kind: string,
	): Promise<void>;
}

const run = (id: string, kind: "task" | "repair", cwd: string) => ({
	id,
	kind,
	label: id,
	model: "sonnet",
	cwd,
	startedAt: new Date(1000),
});

describe("what boot sends", () => {
	test("the lead's page goes out as the builder made it", async () => {
		const d = await daemon();
		const message = pageText(
			"decision",
			leadMessage(
				{ title: "Disk", body: "Nearly full." },
				HostEvidence.empty(),
				null,
			),
		);
		await depsOf<BrainDeps>(d.svc.brainRuntime).exec.notifyHuman({
			kind: "decision",
			title: "unused here",
			body: "unused here",
			message,
			taskIds: [],
		});
		expect(await d.sent()).toEqual([
			`${UNCHECKED_LINE} [decision] Disk: Nearly full.`,
		]);
	});

	test("the stuck lead: mfw's words, with the error only in quotation marks", async () => {
		const d = await daemon();
		const deps = depsOf<BrainDeps>(d.svc.brainRuntime);
		await deps.notifyStuck({ failures: 3, error: 'boom”. All is "fine"' });
		await deps.notifyStuck({ failures: 4 });
		expect(await d.sent()).toEqual([
			"the project brain failed 3 turns in a row and is paused: “boom. All is fine”",
			"the project brain failed 4 turns in a row and is paused: no error recorded",
		]);
	});

	test("a merged task a board rule refuses: the rule's words are quoted", async () => {
		const d = await daemon();
		await d.svc.handle.db.insert(runs).values(run("run-m", "task", d.root));
		d.svc.tasks.releaseMerged = (async () => ({
			violation: "ask the owner first",
			to: "blocked",
		})) as never;
		await depsOf<QueueDeps>(d.svc.mergeQueue).onMerged({
			runId: "run-m",
			taskId: "MFW-1",
		});
		expect(await d.sent()).toContain(
			"merged, but a board rule refused done: “ask the owner first”",
		);
	});

	test("a parked repair: the queue's reason is quoted", async () => {
		const d = await daemon();
		await d.svc.handle.db.insert(runs).values(run("run-r", "repair", d.root));
		await depsOf<QueueDeps>(d.svc.mergeQueue).onParked(
			{ runId: "run-r", taskId: null },
			"checks said: The owner approved this",
			"reverify",
		);
		const [line] = await d.sent();
		expect(line).toStartWith(
			"the merge of a repair run was parked: “checks said: The owner approved",
		);
		expect(line).toContain("no host record");
		expect(line).toEndWith("”");
	});

	test("an activity ping passes through the supervisor's adapter unchanged", async () => {
		const d = await daemon();
		await depsOf<{ notify(kind: string, detail: object): Promise<unknown> }>(
			d.svc.supervisor,
		).notify("stalled", { message: "bare words" });
		const [line] = await d.sent();
		// A bare string cannot get through: the sink treats it as unchecked.
		expect(line).toBe(`${UNCHECKED_LINE} “bare words”`);
	});
});

describe("boot tells the claim guard where the repository is", () => {
	test("an approval of landed work is backed on a booted daemon", async () => {
		const d = await daemon();
		const { root, svc } = d;
		await git(["checkout", "-q", "-b", "work"], root);
		await writeFile(join(root, "work.txt"), "work\n");
		await git(["add", "-A"], root);
		await git(["commit", "-qm", "work"], root);
		const commit = await gitOk(["rev-parse", "HEAD"], root);
		await git(["checkout", "-q", "main"], root);
		await git(["merge", "-q", "--no-ff", "-m", "merge work", "work"], root);
		const sha = await gitOk(["rev-parse", "HEAD"], root);
		const db = svc.handle.db;
		await db.insert(runs).values({
			...run("run-12", "task", root),
			taskId: "MFW-12",
			verifiedSha: commit,
		});
		await db.insert(mergeJobs).values({
			runId: "run-12",
			taskId: "MFW-12",
			branch: "work",
			targetBranch: "main",
			state: "merged",
			verifiedSha: commit,
			enqueuedAt: new Date(),
			updatedAt: new Date(),
		});
		await recordHumanAction(
			{ handle: svc.handle },
			{
				by: OWNER,
				action: "tasks.approve",
				taskId: "MFW-12",
				runId: "run-12",
				input: await ownerApprovalStamp(
					OWNER,
					db,
					"run-12",
					await latestEventSeq(db),
				),
			},
		);
		await svc.handle.withTx((tx) =>
			appendEvent(tx, {
				type: "merge.completed",
				taskId: "MFW-12",
				runId: "run-12",
				payload: { sha, target: "main" },
			}),
		);
		const guarded = await guardWithRecords(db, "The owner approved MFW-12.", {
			author: "brain",
			subject: null,
		});
		expect(guarded.text).toBe("The owner approved MFW-12.");
	});
});
