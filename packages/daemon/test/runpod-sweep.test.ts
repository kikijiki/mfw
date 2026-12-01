/**
 * What the live verification script may delete: only Pods of a namespace it
 * makes itself, and never one that any account under the homes it reads holds
 * a result on.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunPodAccountStore } from "../src/runpod-account-store.ts";
import { parseRunPodPod } from "../src/runpod-client.ts";
import { liveNamespace, sweepNamespace } from "../src/runpod-live-sweep.ts";
import {
	encodeRunPodOwnership,
	RUNPOD_OWNERSHIP_ENV,
} from "../src/runpod-ownership.ts";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const NS = "mfw-live-1700000000000-0badc0de";

async function home(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "mfw-live-sweep-"));
	cleanups.push(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

function pod(id: string, ns: string, owner: string) {
	return parseRunPodPod({
		id,
		name: id,
		desiredStatus: "RUNNING",
		env: {
			[RUNPOD_OWNERSHIP_ENV]: encodeRunPodOwnership({
				v: 1,
				ns,
				account: "mfw-live-verification",
				project: "p",
				run: "r",
				task: null,
				attempt: 1,
				owner,
				create: "c",
				nonce: "00000000-0000-4000-8000-000000000000",
			}),
		},
	});
}

function provider(...pods: ReturnType<typeof pod>[]) {
	const left = [...pods];
	const deletes: string[] = [];
	return {
		deletes,
		listPods: async () => [...left],
		deletePod: async (id: string) => {
			deletes.push(id);
			left.splice(
				left.findIndex((p) => p.id === id),
				1,
			);
		},
	};
}

async function holding(
	dir: string,
	account: string,
	input: { subject: string; ownerKey: string },
): Promise<void> {
	const store = await RunPodAccountStore.open(dir, account);
	await store.holdResult({
		...input,
		leaseRef: null,
		projectId: "p",
		projectName: "p",
		runId: "r",
	});
	store.close();
}

describe("the live verification sweep", () => {
	test.each([
		"mfw",
		"mfw-live",
		"mfw-live-",
		"my-production",
		"x-mfw-live-1",
		"mfw-live-1/../x",
		"mfw-live-1 ",
	])("refuses the namespace %j, and deletes nothing", async (name) => {
		expect(() => liveNamespace(name)).toThrow(/mfw-live-/);
		const fake = provider(pod("one", name, "owner-1"));
		await expect(sweepNamespace(fake, name, [await home()])).rejects.toThrow(
			/mfw-live-/,
		);
		expect(fake.deletes).toEqual([]);
	});

	test("deletes its own Pod, where nothing holds it, and no other", async () => {
		const dir = await home();
		await holding(dir, "main", { subject: "pod:other", ownerKey: "else" });
		const fake = provider(
			pod("mine", NS, "owner-1"),
			pod("other", "someone", "else"),
		);
		await sweepNamespace(fake, NS, [dir, join(dir, "no-such-home")]);
		expect(fake.deletes).toEqual(["mine"]);
	});

	test.each([
		["by its id", { subject: "pod:mine", ownerKey: "unrelated" }],
		["by its owner key", { subject: "lease-9", ownerKey: "owner-1" }],
	] as const)("never deletes a held Pod, known %s", async (_how, hold) => {
		const empty = await home();
		const dir = await home();
		await holding(dir, "another-account", hold);
		const fake = provider(pod("mine", NS, "owner-1"));
		await expect(sweepNamespace(fake, NS, [empty, dir])).rejects.toThrow(
			/holds a run's result/,
		);
		expect(fake.deletes).toEqual([]);
	});

	test("deletes nothing while an account database cannot be read", async () => {
		const dir = await home();
		await mkdir(join(dir, "runpod", "broken"), { recursive: true });
		await writeFile(join(dir, "runpod", "broken", "account.db"), "not sqlite");
		const fake = provider(pod("mine", NS, "owner-1"));
		await expect(sweepNamespace(fake, NS, [dir])).rejects.toThrow();
		expect(fake.deletes).toEqual([]);
	});

	test("stops at more than one Pod", async () => {
		const fake = provider(pod("one", NS, "a"), pod("two", NS, "b"));
		await expect(sweepNamespace(fake, NS, [await home()])).rejects.toThrow(
			/one-Pod/,
		);
		expect(fake.deletes).toEqual([]);
	});
});
