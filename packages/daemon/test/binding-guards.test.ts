import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { boot } from "../src/boot.ts";
import { type CardFacts, describeCard } from "../src/lead/cards.ts";
import { silentLogger } from "../src/log.ts";
import { projectBinding, projectRef } from "../src/project-binding.ts";
import type { Orchestrator } from "../src/services.ts";
import {
	accountFixture,
	FakeRunPodProvider,
	testIntent,
} from "./fixtures/runpod-account.ts";
import { cleanDirs, dirs, repo, temp } from "./support/legacy-upgrade.ts";

/** One test for each guard of the project binding that nothing else pins. */

const running: Orchestrator[] = [];

afterEach(async () => {
	for (const o of running.splice(0)) await o.shutdown().catch(() => {});
	await cleanDirs();
});

describe("the reference states both halves of the binding", () => {
	test("the same identity at another path is another project", () => {
		expect(projectRef(projectBinding("id", "/a"))).not.toBe(
			projectRef(projectBinding("id", "/b")),
		);
	});

	test("another identity at the same path is another project", () => {
		expect(projectRef(projectBinding("one", "/a"))).not.toBe(
			projectRef(projectBinding("two", "/a")),
		);
	});

	test("and the two halves cannot run into each other", () => {
		expect(projectRef({ projectId: "a/b", root: "/c" })).not.toBe(
			projectRef({ projectId: "a", root: "/b/c" }),
		);
	});
});

describe("RunPod adoption", () => {
	test("a lease whose owner nobody can vouch for is never adopted, by any path to it", async () => {
		const provider = new FakeRunPodProvider();
		const made = await accountFixture(provider);
		dirs.push(made.home);
		await made.account.start();
		const lease = await made.account.putLeaseIntent(
			testIntent("run", "nobody"),
		);
		await made.account.command(lease.ref, "x/provision", {
			type: "provision",
		});
		const store = await (
			made.account as unknown as {
				accountStore(): Promise<{
					getLease(ref: string): Promise<{ phase: string }>;
					updateLease(ref: string, patch: { phase: string }): Promise<unknown>;
				}>;
			}
		).accountStore();
		await store.updateLease(lease.ref, { phase: "absent" });
		const record = await store.getLease(lease.ref);
		await made.account.stop();

		const { account } = await accountFixture(provider, {
			mfwHome: made.home,
			isBoundOwner: () => false,
		});
		const adopt = (
			account as unknown as {
				adopt(lease: unknown, pod: unknown, op: string): Promise<unknown>;
			}
		).adopt.bind(account);
		await expect(
			adopt(record, provider.pods[0], "x/adopt"),
		).rejects.toMatchObject({ code: "owner_unavailable" });
		expect(account.gate.status().open).toBe(false);
		await account.stop();
	});
});

describe("settings follow the repository, not the name", () => {
	test("a name that config.json has given to another repository is neither read nor written", async () => {
		const home = await temp("mfw-guard-home-");
		const o = await boot({
			projects: [],
			mfwHome: home,
			log: silentLogger(),
			autostart: false,
		});
		running.push(o);
		const svc = await o.attach({ name: "demo", root: await repo() });
		await svc.settings.get();
		const other = await repo();
		await mkdir(home, { recursive: true });
		const text = JSON.stringify({ projects: [{ name: "demo", root: other }] });
		await writeFile(join(home, "config.json"), text);

		await expect(svc.settings.get()).rejects.toThrow("another repository");
		await expect(
			svc.settings.update({ maxConcurrentRuns: 3 } as never),
		).rejects.toThrow("another repository");
		expect(await Bun.file(join(home, "config.json")).text()).toBe(text);
	});
});

/** Everything a card says in mfw's voice: all of it but its quotation frames. */
const voice = (facts: CardFacts, detail: string) => {
	const card = describeCard(
		{
			id: "x",
			project: "p",
			kind: facts.kind === "trigger_rearm" ? "trigger_disarmed" : "host_grant",
			severity: "attention",
			attention: "act",
			title: "t",
			detail,
			ref: "brain",
			ts: 1,
		},
		facts,
	);
	return {
		card,
		said: JSON.stringify([
			card.title,
			card.why,
			card.from,
			card.options,
			card.facts,
		]),
	};
};

describe("ids reach a card only inside quotation frames", () => {
	const ID = "zq9-planted-identifier";

	test("trigger ids on the arm-again note", () => {
		const { card, said } = voice(
			{ kind: "trigger_rearm", ids: [ID] },
			`Not armed: ${ID}`,
		);
		expect(said).not.toContain(ID);
		expect(card.quotes).toEqual([{ label: "Triggers", text: ID, by: "repo" }]);
	});

	test("Pod ids on the Pod note, labelled as copied from a record", () => {
		const { card, said } = voice(
			{
				kind: "host_grant",
				note: {
					what: "pods",
					subjects: [ID],
					target: "runpod",
					sentence: "No attached project owns these Pods.",
					data: [{ label: "Pods", text: ID, by: "record" }],
				},
			},
			`Pods: “${ID}”.`,
		);
		expect(said).not.toContain(ID);
		for (const q of card.quotes.filter((quote) => quote.text.includes(ID)))
			expect(q.by).toBe("record");
		expect(card.quotes.some((q) => q.text.includes(ID))).toBe(true);
		expect(card.quotes.filter((q) => q.by === "host")).toEqual([
			{
				label: "What to do",
				text: "No attached project owns these Pods.",
				by: "host",
			},
		]);
	});
});

describe("a repository path is data, wherever it is said", () => {
	test("strong words in a folder name are marked, and never under mfw's own words", async () => {
		const home = await temp("mfw-guard-home-");
		const parent = await temp("mfw-guard-parent-");
		const named = join(parent, "verified and merged");
		const { rename } = await import("node:fs/promises");
		await rename(await repo(), named);
		const o = await boot({
			projects: [],
			mfwHome: home,
			log: silentLogger(),
			autostart: false,
		});
		running.push(o);
		const svc = await o.attach({ name: "demo", root: named });
		await writeFile(
			join(home, "workload-secret-grants.json"),
			JSON.stringify({
				version: 1,
				grants: {
					old: {
						id: "old",
						projectId: svc.projectId,
						taskIds: null,
						environment: "OLD",
						source: { kind: "secret", id: "old" },
					},
				},
			}),
		);
		const item = (await svc.inbox.list()).find((i) =>
			i.id.startsWith("host_grant:secret_grants:"),
		);
		expect(item?.title).toBe("some secret grants give nothing right now");
		const quotes = item?.card?.quotes ?? [];
		for (const q of quotes.filter((quote) => quote.by === "host"))
			expect(q.text).not.toContain(parent);
		const path = quotes.find((q) => q.text.includes(parent));
		expect(path?.by).toBe("record");
		expect(path?.text).toContain("no host record");
		expect(item?.detail).toContain("no host record");
	});
});
