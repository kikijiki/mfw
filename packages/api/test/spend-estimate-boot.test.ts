/**
 * Through a booted server with two desks: mfw's estimate of a RunPod charge
 * reaches every figure the desk, the capacity page, the project list and the
 * run metrics are served, each as a field of its own; and a lost lock on the
 * RunPod account is a note on the first desk.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { boot } from "@mfw/daemon/boot";
import { silentLogger } from "@mfw/daemon/log";
import type { Orchestrator } from "@mfw/daemon/services";
import { ulid } from "@mfw/db/ids";
import { recordSpend } from "@mfw/db/spend";
import {
	FakeRunPodProvider,
	reconcilePolicy,
} from "../../daemon/test/fixtures/runpod-account.ts";
import {
	cleanDirs,
	repo,
	temp,
} from "../../daemon/test/support/legacy-upgrade.ts";
import { createCaller } from "../src/root.ts";

let o: Orchestrator;
let api: ReturnType<typeof createCaller>;

async function charge(
	project: string,
	source: "runpod_estimate" | "runpod_billing",
	usd: number,
) {
	const svc = o.get(project);
	const runId = ulid();
	await svc.registry.create({
		id: runId,
		kind: "task",
		label: "worker",
		model: "sonnet",
		providerId: "claude-cli",
		cwd: svc.root,
	});
	await recordSpend(svc.handle.db, {
		kind: "resource",
		accountKey: "runpod:main",
		source,
		runId,
		usd,
		ts: new Date(),
	});
}

beforeAll(async () => {
	const home = await temp("mfw-estimate-home-");
	const projects = [
		{ name: "one", root: await repo() },
		{ name: "two", root: await repo() },
	];
	await writeFile(
		join(home, "config.json"),
		JSON.stringify({
			projects,
			budgets: {
				resources: { "runpod:main": { window: "day", limitUsd: 100 } },
			},
		}),
	);
	o = await boot({
		projects,
		mfwHome: home,
		log: silentLogger(),
		autostart: false,
		runpod: reconcilePolicy,
		runpodClient: new FakeRunPodProvider(),
	});
	api = createCaller({ orchestrator: o });
	await charge("one", "runpod_estimate", 9);
	await charge("one", "runpod_billing", 2);
	await charge("two", "runpod_estimate", 4);
}, 120_000);

afterAll(async () => {
	await o?.shutdown().catch(() => {});
	await cleanDirs();
}, 60_000);

describe("mfw's estimate through a booted server", () => {
	test("is a field of its own on the desk's meter", async () => {
		const { spend } = await api.lead.glance({ project: "one" });
		expect(spend.todayUsd).toBe(11);
		expect(spend.todayEstimatedUsd).toBe(9);
		// The budget is the machine's: both desks' estimates are in it.
		expect(spend.budget).toMatchObject({ usedUsd: 15, estimatedUsd: 13 });
	});

	test("is in the capacity page's spend line, summed over desks, and in its budgets", async () => {
		const fleet = await api.fleet.summary();
		const runpod = fleet.resources.find((r) => r.kind === "runpod");
		expect(runpod?.spend).toMatchObject({ usd: 15, estimatedUsd: 13 });
		expect(fleet.budgets).toHaveLength(1);
		expect(fleet.budgets[0]).toMatchObject({ used: 15, estimated: 13 });
		expect(runpod?.budgets[0]).toMatchObject({ estimated: 13 });
	});

	test("is in each project's summary", async () => {
		const all = await api.projects.summary();
		expect(
			all.map((s) => [s.project, s.spendTodayUsd, s.spendTodayEstimatedUsd]),
		).toEqual([
			["one", 11, 9],
			["two", 4, 4],
		]);
	});

	test("is in the run metrics", async () => {
		const { spend } = await api.system.metrics({ project: "one" });
		expect(spend).toMatchObject({ costUsd: 11, estimatedUsd: 9 });
	});
});

describe("a lost lock on the RunPod account, through a booted server", () => {
	test("is a note on the first desk and on no other", async () => {
		const ids = async (project: string) =>
			(await o.get(project).inbox.list())
				.map((i) => i.id)
				.filter((id) => id.startsWith("host_grant:runpod_lock"));
		// The first desk by its binding, which is made afresh each time.
		const [first, other] = ["one", "two"].sort((a, b) =>
			o.get(a).projectRef < o.get(b).projectRef ? -1 : 1,
		) as [string, string];
		expect(await ids(first)).toEqual([]);
		// The lease running out itself is `runpod-lock-note.test.ts`'s.
		o.runpod.lockTrouble = () => ({ since: Date.UTC(2027, 0, 20, 12) });
		expect(await ids(first)).toHaveLength(1);
		expect(await ids(other)).toEqual([]);
	});
});
