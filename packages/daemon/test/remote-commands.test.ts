import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openProjectDb } from "@mfw/db/client";
import { dispatchAdmissions, runs } from "@mfw/db/schema";
import {
	collectHostNotes,
	type HostNote,
	hostNoteText,
	podRemoveCommand,
	sshStopCommand,
} from "../src/host-notes.ts";
import { remoteRunNotes } from "../src/host-remote-runs.ts";
import { type CardSource, describeCard, quote } from "../src/lead/cards.ts";
import { readLegacyRecords } from "../src/legacy-runs.ts";
import type { ResourceLease } from "../src/resources/types.ts";
import type { RunRow } from "../src/run-registry.ts";

/**
 * The commands a desk note hands the owner to run by hand. The run row they
 * start from is a project's database speaking: a command names only what the
 * host recorded for this project and repository.
 */

const MARKER = "3f".repeat(16);
const HOST = { user: "agent", address: "box.example", port: 2222 };
const DIRECTORY = `/home/agent/.mfw-runs/${MARKER}`;

describe("the SSH stop command", () => {
	test("matches one run's folder and nothing else", () => {
		const command = sshStopCommand(HOST, DIRECTORY) as string;
		expect(command).toBe(
			`ssh -p 2222 agent@box.example "pkill -f -- '/home/agent/[.]mfw-runs/[3]${MARKER.slice(1)}/'"`,
		);
		const pattern = new RegExp(command.split("'")[1] as string);
		expect(pattern.test(`bun run ${DIRECTORY}/support/runtime.js run x`)).toBe(
			true,
		);
		for (const other of [
			`bun run /home/agent/.mfw-runs/${"a".repeat(32)}/support/runtime.js`,
			// "." is matched as itself, not as any character.
			`bun run /home/agent/xmfw-runs/${MARKER}/support/runtime.js`,
			`bun run ${DIRECTORY}x/support`,
			"sshd: agent",
		])
			expect(pattern.test(other)).toBe(false);
		// The shell that carries the pattern is not matched by it.
		expect(pattern.test(`sh -c pkill -f -- '${pattern.source}'`)).toBe(false);
	});

	test("is the same command wherever a note shows it, framed or plain", () => {
		const ssh = sshStopCommand(HOST, DIRECTORY) as string;
		for (const command of [ssh, podRemoveCommand("created-1") as string]) {
			const note: HostNote = {
				what: "remote_run",
				subjects: ["R1"],
				target: "run",
				sentence: "A run is out of reach.",
				data: [
					{ label: "Run", text: 'a "quoted" run', by: "record" },
					{
						label: "Command that stops it, to run yourself",
						text: command,
						by: "record",
						command: true,
					},
				],
			};
			const card = quote("Command", note.data[1]?.text, "record", 500);
			expect(card?.text).toBe(command);
			// What shows no frames: the shell quotes of the command are part of it,
			// and every other datum still cannot close the frame it is in.
			const plain = hostNoteText(note);
			expect(plain).toContain(
				`Command that stops it, to run yourself: “${command}”.`,
			);
			expect(plain).toContain("Run: “a quoted run”.");
		}
	});

	test("is not offered for anything but a run's own folder, spelled plainly", () => {
		for (const directory of [
			"/",
			"/.",
			"/./",
			"/usr",
			"/usr/",
			"/home",
			"/home/",
			"..",
			"/home/agent/.mfw-runs",
			"/home/agent/.mfw-runs/abc",
			`/${MARKER}`,
			`/home/agent/../${MARKER}`,
			`/home/agent/./${MARKER}`,
			`/home//agent/${MARKER}`,
			`${DIRECTORY}/`,
			`relative/${MARKER}`,
			`/home/agent/x;id/${MARKER}`,
			`/home/agent/$(id)/${MARKER}`,
			`/home/agent/a b/${MARKER}`,
			`/home/agent/a\nid/${MARKER}`,
			`/home/agent/'/${MARKER}`,
			`/home/agent/"/${MARKER}`,
			`/home/agent/a|b/${MARKER}`,
			`/home/agent/a*/${MARKER}`,
			`/home/agent/a+/${MARKER}`,
			`/home/agent/(a)/${MARKER}`,
			`/home/agent/‮abc/${MARKER}`,
		])
			expect([directory, sshStopCommand(HOST, directory)]).toEqual([
				directory,
				null,
			]);
	});

	test("is not offered for a host whose user or address needs quoting", () => {
		for (const bad of [
			{ ...HOST, user: "a b" },
			{ ...HOST, user: "-oProxyCommand=id" },
			{ ...HOST, address: "box.example;id" },
			{ ...HOST, address: "$(id)" },
			{ ...HOST, address: "box\nid" },
		])
			expect(sshStopCommand(bad, DIRECTORY)).toBeNull();
	});
});

describe("the Pod delete command", () => {
	test("is not offered for an id that needs quoting", () => {
		expect(podRemoveCommand("created-1")).toBe(
			"runpodctl pod delete created-1",
		);
		for (const id of [
			"",
			"-rf",
			"--all",
			"a b",
			"a;id",
			"$(id)",
			"a\nid",
			"a`id`",
			"a&&id",
			"a|b",
			"a/../b",
			"‮abc",
		])
			expect([id, podRemoveCommand(id)]).toEqual([id, null]);
	});
});

const lease = (projectId: string, remote: string | undefined): ResourceLease =>
	({
		id: `lease-${projectId}`,
		projectId,
		run: { runId: "R1", ...(remote ? { remote } : {}) },
	}) as ResourceLease;

const sshRow = (over: Partial<RunRow> = {}): RunRow =>
	({
		id: "R1",
		kind: "task",
		state: "running",
		executionTarget: "ssh",
		targetLeaseRef: `ssh.box.${MARKER}`,
		targetExecutionPath: `${DIRECTORY}/workspace`,
		targetLifecycleState: "running",
		targetAbsenceConfirmedAt: null,
		...over,
	}) as RunRow;

async function noteFor(input: {
	row?: RunRow;
	leases?: ResourceLease[];
	pod?: { projectId: string; runId: string; podId: string | null } | null;
	hosts?: string[];
}) {
	const [note] = await remoteRunNotes({
		registry: { list: async () => [input.row ?? sshRow()] } as never,
		engine: { outOfReach: async () => true },
		ref: "mine",
		leasesNaming: async () => input.leases ?? [],
		podLease: async () => input.pod ?? null,
		hosts: {
			registry: {
				get: async (id: string) => {
					if (!(input.hosts ?? ["box"]).includes(id))
						throw new Error("no host");
					return {
						config: { ...HOST, id, address: `${id}.example` },
						observed: { home: "/home/agent" },
					};
				},
			},
		} as never,
	});
	if (!note) throw new Error("no note");
	return note;
}

describe("the note about an SSH run mfw does not contact", () => {
	const own = lease("mine", `ssh.box.${MARKER}`);

	test("offers the command for what the host recorded for this project", async () => {
		expect((await noteFor({ leases: [own] })).command).toBe(
			sshStopCommand(HOST, DIRECTORY),
		);
	});

	test("offers none when the host has no record of its own", async () => {
		for (const leases of [
			[],
			[lease("mine", undefined)],
			[lease("theirs", `ssh.box.${MARKER}`)],
		])
			expect((await noteFor({ leases })).command).toBeNull();
	});

	test("offers none while any other binding has a record of the run or folder", async () => {
		for (const other of [
			lease("theirs", `ssh.box.${MARKER}`),
			lease("theirs", undefined),
			lease("an-unbound-older-id", undefined),
		]) {
			const note = await noteFor({ leases: [own, other] });
			expect(note.command).toBeNull();
			expect(note.where).toContain("another project");
		}
	});

	test("takes the host from its own record, never from the project's database", async () => {
		const note = await noteFor({
			leases: [own],
			hosts: ["box", "prod"],
			row: sshRow({ targetLeaseRef: `ssh.prod.${MARKER}` }),
		});
		expect(note.command).toContain("agent@box.example");
		expect(`${note.where} ${note.command}`).not.toContain("prod");
	});

	test("offers none for a recorded path that is not exactly the run's folder", async () => {
		for (const targetExecutionPath of [
			"/./workspace",
			"/usr/workspace",
			"/home/workspace",
			"//./workspace",
			"/home/agent/.mfw-runs/../../../workspace",
			`/home/agent/other/${MARKER}/workspace`,
			DIRECTORY,
			`${DIRECTORY}/workspace/`,
			null,
		])
			expect(
				(
					await noteFor({
						leases: [own],
						row: sshRow({ targetExecutionPath }),
					})
				).command,
			).toBeNull();
	});
});

describe("the note about a RunPod run mfw does not contact", () => {
	const row = sshRow({
		executionTarget: "runpod",
		targetLeaseRef: "runpod_x",
	});

	test("names the delete command only for a Pod this project made for this run", async () => {
		expect(
			(
				await noteFor({
					row,
					pod: { projectId: "mine", runId: "R1", podId: "created-1" },
				})
			).command,
		).toBe("runpodctl pod delete created-1");
		for (const pod of [
			null,
			{ projectId: "theirs", runId: "R1", podId: "created-1" },
			{ projectId: "mine", runId: "R2", podId: "created-1" },
			{ projectId: "mine", runId: "R1", podId: null },
		]) {
			const note = await noteFor({ row, pod });
			expect(note.command).toBeNull();
			expect(note.where).not.toContain("created-1");
		}
	});
});

// The command deletes a Pod whose agent may be working: said as plainly as
// anything else that tells the owner to delete one.
describe("a command that deletes a run's Pod says what that destroys", () => {
	const noteOf = async (deletes: boolean) => {
		const [note] = await collectHostNotes({
			binding: { id: "p", root: "/p" } as never,
			leases: [],
			unownedPods: async () => [],
			remoteRuns: async () => [
				{
					runId: "R1",
					state: "unreachable",
					where: "somewhere",
					command: "runpodctl pod delete created-1",
					...(deletes ? { deletes: true as const } : {}),
				},
			],
		});
		return {
			sentence: note?.sentence ?? "",
			labels: note?.data.map((d) => d.label) ?? [],
		};
	};

	test("in the note and above the command", async () => {
		const said = await noteOf(true);
		expect(said.sentence).toContain(
			"The command below deletes the run's Pod. Deleting it destroys whatever the run did there that has not reached this machine.",
		);
		expect(said.labels).toContain(
			"Command that deletes its Pod and what is on it, to run yourself",
		);
	});

	test("one that only stops processes is called that", async () => {
		const said = await noteOf(false);
		expect(said.sentence).not.toMatch(/delet|destroys/i);
		expect(said.labels).toContain("Command that stops it, to run yourself");
	});

	test("the RunPod command is marked as one that deletes", async () => {
		const note = await noteFor({
			row: sshRow({
				executionTarget: "runpod",
				targetLeaseRef: "runpod_x",
			}),
			pod: { projectId: "mine", runId: "R1", podId: "created-1" },
		});
		expect(note.deletes).toBe(true);
	});
});

describe("what a database records under a project's bare id", () => {
	const dirs: string[] = [];
	afterEach(async () => {
		for (const d of dirs.splice(0)) await rm(d, { recursive: true });
	});

	test("takes only runs filed under that id, and only their requests", async () => {
		const dir = await mkdtemp(join(tmpdir(), "mfw-legacy-"));
		dirs.push(dir);
		const handle = await openProjectDb(dir);
		const now = new Date();
		const run = async (id: string, target: string | null) => {
			await handle.db.insert(runs).values({
				id,
				kind: "task",
				label: id,
				model: "m",
				cwd: dir,
				state: "running",
				startedAt: now,
				targetProjectId: target,
			});
		};
		const admission = (runId: string, requestKey: string) =>
			handle.db.insert(dispatchAdmissions).values({
				id: `a-${requestKey}`,
				taskId: "T-1",
				runId,
				actor: "scheduler",
				state: "launched",
				requestKey,
				requirementsHash: "h",
				resolution: {},
				createdAt: now,
				updatedAt: now,
			});
		await run("mine", "me");
		await run("theirs", "someone");
		await run("none", null);
		await admission("mine", "me/T-1/1");
		await admission("queued", "me/T-1/2");
		// Filed under another id: neither the run nor its request is this one's.
		await admission("theirs", "me/T-1/3");
		await admission("mine-too", "someone/T-1/4");
		await admission("none", "me/T-1/5");
		const records = await readLegacyRecords(handle, "me");
		handle.close();
		expect([...records.runIds]).toEqual(["mine"]);
		expect([...records.requestKeys].sort()).toEqual(["me/T-1/1", "me/T-1/2"]);
	});
});

describe("a stop command on its card", () => {
	const shownOnCard = async (command: string) => {
		const note: HostNote = {
			what: "remote_run",
			subjects: ["R1"],
			target: "run",
			sentence: "A run is out of reach.",
			data: [{ label: "Command", text: command, by: "record", command: true }],
		};
		const card = describeCard(
			{
				kind: "host_grant",
				severity: "warn",
				detail: "",
			} as unknown as CardSource,
			{ kind: "host_grant", note },
		);
		return card.quotes.find((q) => q.label === "Command")?.text;
	};

	test("is exactly the command built, whatever words its folder is made of", async () => {
		for (const words of [
			"go-ahead/the.lead.says",
			"srv/verified-and-deployed",
			"srv/tests/passing",
			"home/fixed/done/merged/landed/healthy",
		]) {
			const built = sshStopCommand(
				HOST,
				`/${words}/${"3f".repeat(16)}`,
			) as string;
			expect(await shownOnCard(built)).toBe(built);
		}
	});

	test("is never offered when it is too long to be shown whole", async () => {
		const marker = "3f".repeat(16);
		for (const length of [300, 380, 420, 460, 500, 900, 5000]) {
			const built = sshStopCommand(HOST, `/${"d".repeat(length)}/${marker}`);
			if (built === null) continue;
			expect(await shownOnCard(built)).toBe(built);
		}
		expect(sshStopCommand(HOST, `/${"d".repeat(900)}/${marker}`)).toBeNull();
		expect(podRemoveCommand("p".repeat(900))).toBeNull();
	});
});
