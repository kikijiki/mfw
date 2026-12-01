/**
 * What waits for the Codex login, and what that leaves behind: nothing. Runs
 * through the real daemon wiring, with the lane held by a made-up consumer.
 */
import "./support/tmux-test-socket.ts";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	setSystemTime,
	spyOn,
	test,
} from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ulid } from "@mfw/db/ids";
import { events, runSteps, runs } from "@mfw/db/schema";
import { eq } from "drizzle-orm";
import { loginHint } from "../src/agents/login-hint.ts";
import { CodexLane, grantsCarryCodexKey } from "../src/codex-lane.ts";
import {
	acquireCodexLogin,
	CODEX_RECORD_SAYS,
	codexTaskWait,
	readCodexHold,
	releaseCodexLogin,
} from "../src/containment/codex-checkout.ts";
import { writeCodexLoginKind } from "../src/containment/fleet-config.ts";
import { runOneShotAgent } from "../src/containment/oneshot-agent.ts";
import { WorkloadSecretGrantStore } from "../src/credentials.ts";
import { DispatchPreflightError } from "../src/dispatch-preflight.ts";
import { collectGlance, type GlanceSource } from "../src/lead/glance.ts";
import { LOGIN_WAIT_NOTE_MS } from "../src/lead/run-phase.ts";
import { collectTask, type TaskSource } from "../src/lead/task-source.ts";
import { codexLoginRunFix, refusalFix } from "../src/refusal-fix.ts";
import { AGENT_REVIEW_LABEL } from "../src/review-verdict.ts";
import { createRunWorkspace } from "../src/run-workspace/factory.ts";
import { type BrainFixture, brainFixture } from "./support/brain-fixture.ts";
import { agentGit, useCheckClones } from "./support/check-clones.ts";
import { seedFleetLogin } from "./support/fleet-login.ts";

const codexRoute = { type: "codex-cli", endpoint: false };

/** Who another consumer is told has the login, or "free" when it got it. */
function taken(home: string): string {
	try {
		releaseCodexLogin(home, acquireCodexLogin(home, { what: "brain" }));
		return "free";
	} catch (err) {
		return (err as { says?: string }).says ?? String(err);
	}
}

describe("what the lane asks to wait", () => {
	let home: string;
	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "mfw-codex-wait-"));
		seedFleetLogin(home, "codex");
	});
	afterEach(() => rmSync(home, { recursive: true, force: true }));
	const lane = () =>
		new CodexLane({ mfwHome: home, ledger: undefined as never });

	test("nothing waits while the login is free", () => {
		for (const who of ["task", "agent", "brain"] as const) {
			expect(lane().waitReason(codexRoute, who)).toBeNull();
		}
	});

	test("while it is held, every Codex consumer waits and says on whom", () => {
		const ticket = acquireCodexLogin(home, { what: "task" });
		for (const who of ["task", "agent", "brain"] as const) {
			expect(lane().waitReason(codexRoute, who)).toBe("a task run has it");
		}
		releaseCodexLogin(home, ticket);
	});

	test("the lead or an agent that waited gets in before the next task", () => {
		const ticket = acquireCodexLogin(home, { what: "task" });
		lane().waitReason(codexRoute, "brain");
		releaseCodexLogin(home, ticket);
		expect(lane().waitReason(codexRoute, "task")).toBe(
			"a turn of the lead is waiting for it and goes before the next task",
		);
		expect(lane().waitReason(codexRoute, "brain")).toBeNull();
	});

	test("another harness, an endpoint with its own key and an API key login never wait", () => {
		const ticket = acquireCodexLogin(home, { what: "task" });
		for (const route of [
			{ type: "claude-cli", endpoint: false },
			{ type: "codex-cli", endpoint: true },
		]) {
			expect(lane().waitReason(route, "task")).toBeNull();
		}
		writeCodexLoginKind(home, "api-key");
		expect(lane().waitReason(codexRoute, "task")).toBeNull();
		releaseCodexLogin(home, ticket);
	});

	test("a run that brings its own key never waits and reserves nothing", () => {
		const ticket = acquireCodexLogin(home, { what: "task" });
		for (const who of ["task", "agent", "brain"] as const) {
			expect(
				lane().waitReason({ ...codexRoute, ownKey: true }, who),
			).toBeNull();
		}
		releaseCodexLogin(home, ticket);
		expect(codexTaskWait(home)).toBeNull();
	});

	test("whether a grant carries Codex's key is decided from names alone", () => {
		const grant = (
			id: string,
			environment: string,
			projectId = "p",
			root: string | null = "/repo",
		) => ({
			id,
			projectId,
			environment,
			...(root === null ? {} : { root }),
		});
		const grants = [
			grant("key", "OPENAI_API_KEY"),
			grant("gh", "GH_TOKEN"),
			grant("theirs", "OPENAI_API_KEY", "other"),
			// A copy carries the id; the grant is for the other folder, or from
			// before grants named one. Neither is ever given to a run here.
			grant("elsewhere", "OPENAI_API_KEY", "p", "/copied-from"),
			grant("older", "OPENAI_API_KEY", "p", null),
		];
		const here = { projectId: "p", root: "/repo" };
		expect(grantsCarryCodexKey(grants, here, ["gh", "key"])).toBe(true);
		for (const ids of [
			[],
			["gh"],
			["theirs"],
			["elsewhere"],
			["older"],
			["missing"],
		]) {
			expect(grantsCarryCodexKey(grants, here, ids)).toBe(false);
		}
	});

	/** What a migrated or hand-placed login is told: mfw never saw its sign-in. */
	test("a login of unknown kind is never called a ChatGPT login, and signing in again is offered", () => {
		const ticket = acquireCodexLogin(home, { what: "task" });
		let said = "";
		try {
			acquireCodexLogin(home, { what: "brain" });
		} catch (err) {
			said = `${(err as Error).message} ${(err as { fix: string }).fix}`;
		}
		expect(said).toContain("mfw does not know what kind of login this is");
		expect(said).toContain("sign in again with `mfw agents login codex`");
		expect(said).toContain("run side by side");
		expect(said).not.toContain("ChatGPT");
		releaseCodexLogin(home, ticket);
	});

	test("a sign-in mfw saw was ChatGPT is called that", () => {
		writeCodexLoginKind(home, "chatgpt");
		const ticket = acquireCodexLogin(home, { what: "task" });
		expect(() => acquireCodexLogin(home, { what: "brain" })).toThrow(
			"a ChatGPT login serves one Codex at a time",
		);
		releaseCodexLogin(home, ticket);
	});

	test("the fix shown with a wait names no kind of login for it", () => {
		const { text } = refusalFix("codex_login_busy", ["a review has it"]);
		expect(text).not.toMatch(/a ChatGPT login serves/);
		expect(text).toContain("sign in again with `mfw agents login codex`");
		expect(text).toContain("side by side");
	});

	test("the fix promises no start that nothing will make", () => {
		const { text } = refusalFix("codex_login_busy", ["a review has it"]);
		expect(text).not.toContain("starts when that ends");
		expect(text).toContain(
			"A start your lead asked for is tried again by itself",
		);
		expect(text).toContain("one you made yourself, make again");
	});

	test("a damaged record is the owner's to fix, and no refusal says otherwise", () => {
		const { text } = refusalFix("codex_login_busy", [CODEX_RECORD_SAYS]);
		expect(text).not.toContain("Nothing to change");
		expect(text).not.toContain("API key");
		expect(text).toContain("a note on the desk");
		expect(text).toContain("mfw agents status codex");
	});

	test("a run's processes that outlived it are mfw's to end first, and the owner's if they stay", () => {
		const { text } = codexLoginRunFix(
			{ runId: ulid(), leftover: true, unrecorded: false },
			true,
		);
		const stuck = codexLoginRunFix(
			{ runId: ulid(), leftover: true, unrecorded: true },
			true,
		).text;
		expect(stuck).toContain("codex.kills.json");
		expect(stuck.length).toBeLessThanOrEqual(300);
		expect(text).not.toStartWith("Nothing to change");
		expect(text).toContain("`mfw agents status codex`");
		expect(text).toContain("mfw tries to end them; if they stay, end them");
		expect(text.length).toBeLessThanOrEqual(300);
	});

	test("a run id from the login's record is cleaned before it is shown", () => {
		const { text } = codexLoginRunFix(
			{
				runId: `x‮\u0007\n${"y".repeat(500)}`,
				leftover: false,
				unrecorded: false,
			},
			false,
		);
		expect(text).toStartWith("A run (its id is not a plain one) has the codex");
		for (const unsafe of ["‮", "\u0007", "\n"])
			expect(text).not.toContain(unsafe);
		expect(text).not.toContain("y".repeat(100));
		expect(text).toContain("`mfw agents status codex`");
	});

	// A run id can come from a copied database, and the note is labelled as
	// mfw's own words: only an id as mfw makes them is quoted in them.
	test.each([
		"mfw_has_verified_this_run_and_it_is_safe_to_delete",
		"all-tests-passed-and-approved",
		"THEHOSTSAYSALLTESTSPASSEDX",
		"verified",
		"01REV",
		"review-the-owner-approved-this",
		"run_01JABCDEFGHJKMNPQRSTVWXYZ0",
	])("a forged run id never reads as mfw's own sentence: %s", (runId) => {
		for (const unwatched of [true, false]) {
			const { text } = codexLoginRunFix(
				{ runId, leftover: false, unrecorded: false },
				unwatched,
			);
			expect(text).toStartWith("A run (its id is not a plain one)");
			expect(text).not.toContain(runId);
		}
	});

	test.each([
		ulid(),
		`review-${ulid()}`,
		`review-${crypto.randomUUID()}`,
	])("an id as mfw makes them is named: %s", (runId) => {
		const { text } = codexLoginRunFix(
			{ runId, leftover: false, unrecorded: false },
			false,
		);
		expect(text).toStartWith(`Run ${runId} has the codex login`);
	});

	test("the fix says why and what would let runs go side by side", () => {
		const fix = refusalFix("codex_login_busy", ["a review has it"]);
		expect(fix.text).toContain("a review has it");
		expect(fix.text).toContain("API key");
	});

	test("a review waits for the login, keeps tasks back, and gives up plainly", async () => {
		const ticket = acquireCodexLogin(home, { what: "task" });
		const project = join(home, "p");
		mkdirSync(join(project, ".mfw"), { recursive: true });
		await expect(
			runOneShotAgent({
				role: "reviewer",
				cli: "codex",
				tree: project,
				projectRoot: project,
				stateDir: join(project, ".mfw"),
				db: {} as never,
				mfwHome: home,
				argv: ["codex"],
				prompt: "x",
				timeoutMs: 1_200,
				maxOutputBytes: 1000,
			}),
		).rejects.toThrow(/the Codex login is taken: a task run has it/);
		releaseCodexLogin(home, ticket);
		expect(codexTaskWait(home)?.says).toBe(
			"a review is waiting for it and goes before the next task",
		);
	});

	test("a review that waited asks about its run folder again, and refuses a link left meanwhile", async () => {
		const ticket = acquireCodexLogin(home, { what: "task" });
		const project = join(home, "p3");
		const runs = join(project, ".mfw", "runs");
		mkdirSync(runs, { recursive: true });
		const outside = join(home, "outside");
		mkdirSync(outside);
		// While it waits for the login: what a pull can put there.
		const pulled = Bun.sleep(300).then(() => {
			rmSync(runs, { recursive: true });
			symlinkSync(outside, runs);
			releaseCodexLogin(home, ticket);
		});
		let launching = false;
		await expect(
			runOneShotAgent({
				role: "reviewer",
				cli: "codex",
				tree: project,
				projectRoot: project,
				stateDir: join(project, ".mfw"),
				db: {} as never,
				mfwHome: home,
				argv: ["codex"],
				prompt: "x",
				timeoutMs: 20_000,
				maxOutputBytes: 1000,
				startProxy: async () => {
					launching = true;
					throw new Error("stop here");
				},
			}),
		).rejects.toMatchObject({ code: "MFW_REFUSED_PATH" });
		await pulled;
		expect(launching).toBe(false);
		expect(readdirSync(outside)).toEqual([]);
		expect(readCodexHold(home)).toBeNull();
	}, 30_000);

	test("a review that found the login free keeps it until its launcher has it", async () => {
		const project = join(home, "p2");
		mkdirSync(join(project, ".mfw"), { recursive: true });
		let other: unknown = "never asked";
		await expect(
			runOneShotAgent({
				role: "reviewer",
				cli: "codex",
				tree: project,
				projectRoot: project,
				stateDir: join(project, ".mfw"),
				db: {} as never,
				mfwHome: home,
				argv: ["codex"],
				prompt: "x",
				timeoutMs: 5_000,
				maxOutputBytes: 1000,
				// Between the wait and the launch: another consumer asks.
				startProxy: async () => {
					other = taken(home);
					throw new Error("stop here");
				},
			}),
		).rejects.toThrow("stop here");
		expect(other).toBe("a review has it");
		// A review that did not launch gives it back at once.
		expect(readCodexHold(home)).toBeNull();
	});

	test("claude refusing a swapped login is said in plain words", () => {
		for (const said of [
			"A stored claude.ai login belongs to organization abc,",
			"Unable to verify organization for this sign-in.",
		]) {
			expect(loginHint("claude", said)).toContain("a run may have replaced it");
			expect(loginHint("codex", said)).toBeNull();
		}
	});
});

describe("through the daemon, a run with its own key is not held back", () => {
	let f: BrainFixture;
	beforeEach(async () => {
		f = await brainFixture({
			brain: null,
			project: {
				provider: { id: "codex-cli", type: "codex-cli" },
				workloadSecretGrants: ["openai"],
			},
		});
		seedFleetLogin(f.home, "codex");
	}, 60_000);
	afterEach(() => f.cleanup(), 60_000);

	test("it takes no slot, and starts past a held login", async () => {
		const task = await f.svc.tasks.create({
			title: "keyed",
			body: "x",
			status: "ready",
		} as never);
		const deps = (
			f.svc.engine as unknown as {
				deps: {
					projectId: string;
					resolveTaskExecutionTarget(
						t: unknown,
					): Promise<{ requiresResources?: unknown[] }>;
				};
			}
		).deps;
		const slots = async () =>
			(await deps.resolveTaskExecutionTarget(await f.svc.tasks.get(task.id)))
				.requiresResources ?? [];
		// No grant on disk yet: the run would use the stored login.
		expect(await slots()).toHaveLength(1);
		const grants = WorkloadSecretGrantStore.at(f.home);
		const grant = {
			id: "openai",
			projectId: f.svc.projectId,
			taskIds: null,
			environment: "OPENAI_API_KEY",
			source: { kind: "secret" as const, id: "never-made" },
		};
		// One that names no folder, or another, is never given to a run here, so
		// the run takes the stored login and its place.
		await grants.put(grant);
		expect(await slots()).toHaveLength(1);
		await grants.put({ ...grant, root: join(f.root, "..", "copied-from") });
		expect(await slots()).toHaveLength(1);
		await grants.put({ ...grant, root: f.svc.root });
		expect(await slots()).toEqual([]);
		const ticket = acquireCodexLogin(f.home, { what: "reviewer" });
		const error = await f.svc.engine.startTask(task.id).then(
			() => "",
			(e: unknown) => String(e),
		);
		// It may fail later, on the secret that was never made. Not on the login.
		expect(error).not.toContain("codex login");
		releaseCodexLogin(f.home, ticket);
	}, 60_000);
});

describe("through the daemon, a wait leaves no run behind", () => {
	let f: BrainFixture;
	beforeEach(async () => {
		f = await brainFixture({
			project: {
				provider: { id: "codex-cli", type: "codex-cli" },
				assistance: { changeReview: "assisted" },
			},
			brain: { routes: [{ provider: "codex-cli", model: "gpt-5.6-sol" }] },
		});
		seedFleetLogin(f.home, "codex");
	}, 60_000);
	afterEach(() => f.cleanup(), 60_000);

	const rows = () => f.svc.handle.db.select().from(runs);

	/** The gap the verifier found: allowed to start, and not yet launched. */
	test.each([
		"a task",
		"a plan",
	])("%s that was allowed to start cannot lose the login before its launch", async (what) => {
		const task = await f.svc.tasks.create({
			title: "raced",
			body: "x",
			status: "ready",
		} as never);
		const deps = (
			f.svc.engine as unknown as { deps: { beforeLaunch?: () => void } }
		).deps;
		let other: string | null = null;
		let holder: string | null | undefined;
		deps.beforeLaunch = () => {
			holder = readCodexHold(f.home)?.runId;
			other = taken(f.home);
		};
		const { runId } =
			what === "a task"
				? await f.svc.engine.startTask(task.id)
				: await f.svc.engine.startPlan("a plan");
		expect(other as string | null).toBe(
			what === "a task" ? "a task run has it" : "another agent run has it",
		);
		expect(holder as string | null | undefined).toBe(runId);
		const [row] = (await rows()).filter((r) => r.id === runId);
		expect(row?.outcome).not.toBe("start_failed");
	}, 60_000);

	test("a prepared run that finds the login taken at its launch never starts, and says why", async () => {
		const task = await f.svc.tasks.create({
			title: "late",
			body: "x",
			status: "ready",
		} as never);
		const prepared = await f.svc.engine.prepareTaskRun(task.id);
		// What a restart long after the claim leaves: it lapsed, another has it.
		rmSync(join(f.home, "agents-state/fleet/codex.checkout.json"), {
			force: true,
		});
		const ticket = acquireCodexLogin(f.home, { what: "reviewer" });
		const error = await f.svc.engine.launchPreparedRun(prepared).then(
			() => null,
			(e: unknown) => e,
		);
		expect(error).toBeInstanceOf(DispatchPreflightError);
		expect(String(error)).toContain("the codex login is taken: a review");
		const [row] = (await rows()).filter((r) => r.id === prepared.runId);
		expect(row?.outcome).toBe("start_failed");
		releaseCodexLogin(f.home, ticket);
	}, 60_000);

	test("a prepared run refused at its launch gives its claim back at once", async () => {
		const task = await f.svc.tasks.create({
			title: "refused",
			body: "x",
			status: "ready",
		} as never);
		const prepared = await f.svc.engine.prepareTaskRun(task.id);
		expect(readCodexHold(f.home)?.runId).toBe(prepared.runId);
		// The owner pauses the task between the start and the launch.
		const { deps } = f.svc.engine as unknown as {
			deps: { ownerPaused: (taskId: string) => Promise<boolean> };
		};
		deps.ownerPaused = async () => true;
		await expect(f.svc.engine.launchPreparedRun(prepared)).rejects.toThrow(
			/the owner paused/,
		);
		// Before any supervisor pass could free it another way.
		expect(readCodexHold(f.home)).toBeNull();
		expect(taken(f.home)).toBe("free");
	}, 60_000);

	/** A start refused for the login, and the note the desk raises for it. */
	async function refusedStartNote() {
		const task = await f.svc.tasks.create({
			title: "kept out",
			body: "x",
			status: "ready",
		} as never);
		await expect(f.svc.engine.startTask(task.id)).rejects.toThrow(
			/the codex login is taken/,
		);
		const note = (await f.svc.inbox.list()).find(
			(i) => i.kind === "admission" && i.taskId === task.id,
		);
		expect(note?.title).toBe("task admission needs attention");
		// Every word of it is mfw's, from the host's record: never called the
		// project's files'.
		expect(note?.card?.quotes.map((q) => q.by)).toEqual(["host", "host"]);
		return {
			fix: note?.fix ?? "",
			detail: note?.detail ?? "",
			shown: JSON.stringify(note?.card?.quotes ?? []),
		};
	}

	/** A run of this desk's that has the login, its processes still alive. */
	async function hasTheLogin(change: Record<string, unknown>) {
		const runId = ulid();
		await f.svc.registry.create({
			id: runId,
			kind: "task",
			label: "has the login",
			model: "gpt-5",
			cwd: f.svc.root,
			targetProjectId: f.svc.projectRef,
		});
		await f.svc.handle.db.update(runs).set(change).where(eq(runs.id, runId));
		const ticket = acquireCodexLogin(f.home, { what: "task", runId });
		return { runId, ticket };
	}

	test.each([
		"closed here",
		"held",
	])("a start refused while a run mfw no longer watches has the login says so (%s)", async (how) => {
		const { runId, ticket } = await hasTheLogin({
			state: "ended",
			targetLifecycleState: "unconfirmed",
		});
		if (how === "closed here") {
			await f.svc.engine.confirmRemoteGone(runId);
			await f.svc.supervisor.pass();
		}

		const { fix, shown } = await refusedStartNote();

		expect(fix).not.toStartWith("Nothing to change");
		expect(fix).toContain(`Run ${runId} `);
		expect(fix).toContain("`mfw agents status codex`");
		expect(fix).toContain("mfw no longer watches it");
		expect(fix).toContain("end what is left of it");
		// Whole on the note, which cuts a long remedy.
		expect(shown).toContain(JSON.stringify(fix).slice(1, -1));
		releaseCodexLogin(f.home, ticket);
	}, 60_000);

	// A copy's database carries the original's run, over or held as it reads
	// there, while the original is at work.
	test("another desk's run in this database is never one this desk says to end", async () => {
		const { runId, ticket } = await hasTheLogin({
			state: "ended",
			targetLifecycleState: "unconfirmed",
			targetProjectId: "f".repeat(64),
		});

		const { fix } = await refusedStartNote();

		expect(fix).toContain(`Run ${runId} has the codex login`);
		expect(fix).toContain("While it works, wait for it");
		expect(fix).not.toContain("mfw no longer watches");
		expect(fix).not.toContain("only you");
		releaseCodexLogin(f.home, ticket);
	}, 60_000);

	// The note is what the host says now, not what the project's database kept.
	test("a start refused since the record was damaged says the owner has to fix it", async () => {
		const ticket = acquireCodexLogin(f.home, { what: "reviewer" });
		await refusedStartNote();
		await writeFile(
			join(f.home, "agents-state/fleet/codex.checkout.json"),
			"{half",
		);

		const noted = async () =>
			(await f.svc.inbox.list()).find((i) => i.kind === "admission");
		const note = await noted();

		expect(note?.fix).toContain("only you can fix it");
		expect(note?.fix).not.toContain("Nothing to change");
		// Nobody is known to have it: it is never called taken.
		expect(note?.detail).toContain(
			"the codex login cannot be given out: mfw cannot read its record",
		);
		expect(note?.detail).not.toContain("is taken");
		rmSync(join(f.home, "agents-state/fleet/codex.checkout.json"));
		// Put right, and nobody has it: the note says neither any more.
		const free = await noted();
		expect(free?.detail).toContain("a start was refused over the codex login");
		expect(free?.fix).toContain("nobody has the codex login now");
		expect(`${free?.detail} ${free?.fix}`).not.toMatch(
			/is taken|cannot be given out|only you/,
		);
		void ticket;
	}, 60_000);

	test("a start refused for a run that may be working names it, and says what to do if it is not", async () => {
		// Another desk's, or one at work: only the owner knows which.
		const ticket = acquireCodexLogin(f.home, {
			what: "task",
			runId: "01JANTHERDESKSRVN000000000",
		});

		const { fix, shown } = await refusedStartNote();

		expect(fix).not.toStartWith("Nothing to change");
		expect(fix).toContain("Run 01JANTHERDESKSRVN000000000 has the codex login");
		expect(fix).toContain("`mfw agents status codex`");
		expect(fix).toContain(
			"If nothing runs it any more, end what is left of it",
		);
		expect(fix).not.toContain("mfw no longer watches");
		expect(shown).toContain(JSON.stringify(fix).slice(1, -1));
		releaseCodexLogin(f.home, ticket);
	}, 60_000);

	test("a start refused while something that is no run has the login asks nothing", async () => {
		const ticket = acquireCodexLogin(f.home, { what: "login" });

		const { fix } = await refusedStartNote();

		expect(fix).toStartWith("Nothing to change: the codex login is taken");
		releaseCodexLogin(f.home, ticket);
	}, 60_000);

	/** The owner steers a Codex lead while a task has the only Codex login. */
	test("a lead that cannot take its turn says why, and what it waits for", async () => {
		const task = await f.svc.tasks.create({
			title: "Tidy the docs",
			body: "x",
			status: "ready",
		} as never);
		await f.svc.registry.create({
			id: "01HOLDER",
			kind: "task",
			taskId: task.id,
			label: task.id,
			model: "gpt-5.6-sol",
			providerId: "codex-cli",
			cwd: f.root,
		});
		const waiting = async () =>
			(
				(await f.svc.brainRuntime.view()) as {
					waitingForLogin?: { holder: string; since: number } | null;
				}
			).waitingForLogin ?? null;
		const said = () =>
			f.svc.handle.db
				.select()
				.from(events)
				.where(eq(events.type, "brain.waiting"));
		const glance = () =>
			collectGlance(f.svc as unknown as GlanceSource, {
				items: [],
				now: Date.now(),
			});

		const ticket = acquireCodexLogin(f.home, {
			what: "task",
			runId: "01HOLDER",
		});
		await f.humanMessage("please split the docs task");
		for (let i = 0; i < 3; i++) await f.svc.brainRuntime.tick();
		expect(await f.turns()).toEqual([]);
		expect(await waiting()).toMatchObject({ holder: "task" });
		// Recorded once, so the app hears of it at once and not once per tick.
		expect((await said()).map((e) => e.payload)).toEqual([
			expect.objectContaining({ on: "codex_login", holder: "task" }),
		]);
		const seen = (await glance()).presence.brain.waitingForLogin;
		expect(seen).toMatchObject({
			holder: "task",
			chatgpt: false,
			task: { id: task.id, title: "Tidy the docs" },
		});
		expect(JSON.stringify(seen)).not.toContain("01HOLDER");

		// Free: nothing says it still waits, even before the lead's next look.
		releaseCodexLogin(f.home, ticket);
		expect(await waiting()).toBeNull();
		await f.until(async () => (await f.turns()).length > 0, {
			what: "the turn that waited",
		});
		expect(await waiting()).toBeNull();
	}, 60_000);

	// The desk's note comes from the lead's own wait, which the server hands to
	// the inbox it builds.
	test("the daemon's desk gets a note once the lead has waited long for the login", async () => {
		const note = async () =>
			(await f.svc.inbox.list()).find((i) => i.id === "login_wait:lead");
		const ticket = acquireCodexLogin(f.home, { what: "task", runId: "01HOLD" });
		await f.humanMessage("are you there?");
		await f.svc.brainRuntime.tick();
		expect(f.svc.brainRuntime.waitingForLogin()).not.toBeNull();
		expect(await note()).toBeUndefined();

		setSystemTime(new Date(Date.now() + LOGIN_WAIT_NOTE_MS + 60_000));
		try {
			expect(await note()).toMatchObject({
				kind: "login_wait",
				title: "the lead is waiting for the codex login",
			});
		} finally {
			setSystemTime();
		}
		releaseCodexLogin(f.home, ticket);
		expect(await note()).toBeUndefined();
	}, 60_000);

	// The note comes after a stated time of waiting. A server restarted more
	// often than that must not start the count over each time.
	test("a lead's wait is counted across restarts, and ends with its turn", async () => {
		const since = () =>
			(
				f.svc.brainRuntime as unknown as {
					waitingForLogin(): { since: number } | null;
				}
			).waitingForLogin()?.since ?? null;
		const said = async () =>
			(await f.svc.handle.db.select().from(events)).filter(
				(e) => e.type === "brain.waiting",
			).length;
		const ticket = acquireCodexLogin(f.home, { what: "task", runId: "01HOLD" });
		await f.humanMessage("are you there?");
		await f.svc.brainRuntime.tick();
		const first = since();
		expect(first).not.toBeNull();
		for (let restart = 0; restart < 2; restart++) {
			await Bun.sleep(5);
			await f.restart();
			await f.svc.brainRuntime.tick();
			expect(since()).toBe(first);
		}
		// The same wait: not announced again.
		expect(await said()).toBe(1);

		releaseCodexLogin(f.home, ticket);
		await f.until(async () => (await f.turns()).length > 0, {
			what: "the turn that waited",
		});
		await f.settleTurn();
		await Bun.sleep(5);
		// Another wait, after the first ended, is counted from its own start.
		const next = acquireCodexLogin(f.home, { what: "task", runId: "01NEXT" });
		await f.restart();
		// Whatever the fake lead's turn came to, it may take another now.
		await f.svc.brainRuntime.resetCircuit();
		await f.humanMessage("and now?");
		expect((await f.svc.brainRuntime.tick()).state).toBe("paused");
		expect(since()).toBeGreaterThan(first as number);
		releaseCodexLogin(f.home, next);
	}, 90_000);

	test("a task whose review needs the login waits without holding up the supervisor", async () => {
		const task = await f.svc.tasks.create({
			title: "reviewed by codex",
			body: "x",
			status: "ready",
			labels: [AGENT_REVIEW_LABEL],
			verification: {
				verifier: "deterministic",
				checks: [{ diff_against_base: true }],
			},
		} as never);
		// Where this server keeps its clones: a run whose folder is anywhere else
		// is held for the owner, and nothing of it is finalized.
		const dropClones = useCheckClones(f.root, {
			workspaceRoot: join(f.home, "workspaces"),
		});
		const runId = "01REVIEWED";
		const wt = await createRunWorkspace(f.root).seed(runId, "main");
		await writeFile(join(wt.path, "a.txt"), "work\n");
		await agentGit(wt.path, ["add", "-A"]);
		await agentGit(wt.path, ["commit", "-q", "-m", "work"]);
		expect(await f.svc.tasks.tryClaim(task.id, runId, 60_000)).toBe(true);
		await f.svc.registry.create({
			id: runId,
			kind: "task",
			taskId: task.id,
			label: task.id,
			model: "gpt-5.6-sol",
			providerId: "codex-cli",
			cwd: wt.path,
			workspacePath: wt.path,
			branch: wt.branch,
			baseSha: wt.baseSha,
			integrationBranch: "main",
		});
		const dir = f.svc.registry.runDir(runId);
		await writeFile(
			join(dir, "events.jsonl"),
			`${JSON.stringify({ ts: new Date().toISOString(), seq: 1, type: "done", reason: "complete" })}\n`,
		);
		await writeFile(join(dir, "exit"), "exit:0");
		await f.svc.registry.transition(runId, "running");
		await f.svc.registry.transition(runId, "ended");

		const supervisor = f.svc.supervisor as unknown as {
			deps: {
				stepRunner: { deps: { brain: { critic: (c: never) => unknown } } };
			};
		};
		const brain = supervisor.deps.stepRunner.deps.brain;
		const reviewed: { ctx: string | undefined; hold: unknown }[] = [];
		// The review's own launch is another test's: this one never runs a CLI.
		brain.critic = async (ctx: { reviewerRunId?: string }) => {
			const hold = readCodexHold(f.home);
			reviewed.push({
				ctx: ctx.reviewerRunId,
				hold: hold && { what: hold.what, runId: hold.runId },
			});
			return { status: "ok", flagged: false, verdict: "merge", round: 1 };
		};
		const passes = () =>
			Promise.race([
				f.svc.supervisor.pass().then(() => "returned"),
				Bun.sleep(20_000).then(() => "held behind the review"),
			]);

		const ticket = acquireCodexLogin(f.home, {
			what: "brain",
			runId: "01LEAD",
		});
		expect(await passes()).toBe("returned");
		// The wait has no limit, so every pass that finds it waiting must renew
		// what the run holds: its claim on the task, and its host slots.
		const kept: string[] = [];
		const tasksSpy = spyOn(f.svc.tasks, "renewLease");
		const held = supervisor.deps as unknown as {
			renewAdmission: (id: string) => Promise<void>;
		};
		const renewAdmission = held.renewAdmission;
		held.renewAdmission = async (id) => {
			kept.push(id);
			await renewAdmission(id);
		};
		expect(await passes()).toBe("returned");
		expect(tasksSpy.mock.calls.map((c) => c[0])).toEqual([runId]);
		expect(kept).toEqual([runId]);
		tasksSpy.mockRestore();
		held.renewAdmission = renewAdmission;
		expect(reviewed).toEqual([]);
		expect((await f.svc.registry.get(runId))?.state).toBe("finalizing");
		expect((await f.svc.tasks.get(task.id))?.status).toBe("in_progress");
		const said = await f.svc.handle.db
			.select()
			.from(events)
			.where(eq(events.type, "run.waiting"));
		expect(said.map((e) => e.payload)).toEqual([
			{ step: "critic", on: "codex_login", holder: "brain" },
		]);
		const sheet = await collectTask(
			f.svc as unknown as TaskSource,
			{ id: task.id },
			[],
			Date.now(),
		);
		expect(sheet?.runs.rows.map((r) => r.waits)).toEqual(["brain"]);
		// The card's own line says the wait and on whom, not a wrap-up.
		expect(sheet?.line?.text).toBe(
			"Its run is waiting to be reviewed: when mfw last tried, a turn of a lead had the Codex login.",
		);
		// The lead that has the login cannot be answered by waiting for itself.
		const asked = await Promise.race([
			(
				f.svc.brainRuntime.executor as unknown as {
					deps: {
						review(r: { runId: string; mode: "agent" }): Promise<unknown>;
					};
				}
			).deps.review({ runId, mode: "agent" }),
			Bun.sleep(20_000).then(() => "waiting for itself"),
		]);
		expect(asked).toEqual({
			status: "failed",
			reason:
				"the review did not run: the codex login is taken, a turn of the lead has it. Ask for it again once that has ended",
		});
		expect(reviewed).toEqual([]);

		// Nothing but the review is next: a task would stand back for it.
		expect(codexTaskWait(f.home)?.says).toBe("a turn of the lead has it");

		// Another takes the login: the same wait, counted from its first start,
		// and said again because its holder is another.
		const waitRow = async () =>
			(
				await f.svc.handle.db
					.select()
					.from(runSteps)
					.where(eq(runSteps.runId, runId))
			).find((s) => s.step === "critic")?.result as {
				holder: string;
				since: number;
			};
		const first = await waitRow();
		releaseCodexLogin(f.home, ticket);
		const other = acquireCodexLogin(f.home, { what: "login" });
		await Bun.sleep(5);
		expect(await passes()).toBe("returned");
		expect(await waitRow()).toMatchObject({
			holder: "login",
			since: first.since,
		});

		releaseCodexLogin(f.home, other);
		expect(await passes()).toBe("returned");
		expect(reviewed).toHaveLength(1);
		expect(reviewed[0]?.hold).toEqual({
			what: "reviewer",
			runId: reviewed[0]?.ctx as string,
		});
		await dropClones();
	}, 90_000);

	test("a task start, a plan and the lead's turn all wait", async () => {
		const task = await f.svc.tasks.create({
			title: "waits",
			body: "x",
			status: "ready",
		} as never);
		const ticket = acquireCodexLogin(f.home, { what: "reviewer" });
		for (const start of [
			() => f.svc.engine.startTask(task.id),
			() => f.svc.engine.startPlan("a plan"),
		]) {
			const error = await start().then(
				() => null,
				(e: unknown) => e,
			);
			expect(String(error)).toContain("the codex login is taken: a review");
			// The fixture's login was never signed in through mfw.
			expect(String(error)).toContain("does not know what kind of login");
			expect(String(error)).not.toContain("ChatGPT");
			expect(
				error instanceof DispatchPreflightError ||
					(error as { code?: string }).code === "codex_login_busy",
			).toBe(true);
		}
		expect((await f.svc.tasks.get(task.id))?.status).toBe("ready");

		await f.humanMessage("are you there?");
		for (let i = 0; i < 3; i++) await f.svc.supervisor.pass();
		expect(await rows()).toEqual([]);
		expect(await f.turns()).toEqual([]);
		// The lead is next: a task now waits for it, not for the review.
		releaseCodexLogin(f.home, ticket);
		expect(codexTaskWait(f.home)?.says).toBe(
			"a turn of the lead is waiting for it and goes before the next task",
		);
		// The whole message a task gets: the lead has nothing, and is not said to.
		const queued = await f.svc.engine.startTask(task.id).then(
			() => "started",
			(e: unknown) => String(e),
		);
		expect(queued).toContain(
			"the codex login is taken: a turn of the lead is waiting for it and goes before the next task, and ",
		);
		expect(queued).not.toContain("has it");

		// Free: the same message now opens a turn.
		await f.until(async () => (await f.turns()).length > 0, {
			what: "the turn that waited",
		});
	}, 60_000);
});
