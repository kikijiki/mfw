import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openProjectDb, type ProjectDbHandle } from "@mfw/db/client";
import { EventBus } from "@mfw/db/eventlog";
import { brainActions } from "@mfw/db/schema";
import { eq } from "drizzle-orm";
import {
	applyEnvCard,
	describeEnvCard,
	ENV_ALLOW_TOOL,
	envCardArgs,
	raiseEnvCard,
} from "../src/containment/dev-env-card.ts";
import { resolveDevEnv } from "../src/containment/dev-env-resolve.ts";
import { EnvTrustStore } from "../src/containment/dev-env-trust.ts";
import { git } from "../src/git.ts";
import { describeHeld } from "../src/inbox.ts";
import { brainUnit } from "./support/brain-unit.ts";
import { OWNER } from "./support/owner.ts";

let base: string;
let root: string;
let mfwHome: string;
let handle: ProjectDbHandle;
const config = { setup: ["bun install"] };

const resolve = () =>
	resolveDevEnv({
		mfwHome,
		project: "p",
		root,
		config,
		rev: "main",
		build: false,
	});

beforeAll(async () => {
	base = realpathSync(mkdtempSync(join(tmpdir(), "dev-env-card-")));
	root = join(base, "p");
	mfwHome = join(base, "mfw");
	mkdirSync(join(root, ".mfw"), { recursive: true });
	mkdirSync(mfwHome);
	await git(["init", "-q", "-b", "main", "."], root);
	await git(["config", "user.email", "t@t"], root);
	await git(["config", "user.name", "t"], root);
	writeFileSync(join(root, ".envrc"), "use flake\n");
	writeFileSync(join(root, "package.json"), "{}\n");
	await git(["add", "-A"], root);
	await git(["commit", "-q", "-m", "one"], root);
	handle = await openProjectDb(join(root, ".mfw"));
});
afterAll(() => {
	handle.close();
	rmSync(base, { recursive: true, force: true });
});

describe("the dev environment card", () => {
	test("raised once per commit and content, showing every file and hash", async () => {
		const r = await resolve();
		const args = envCardArgs("p", config, r);
		expect(args?.files.map((f) => f.path)).toEqual([".envrc", "package.json"]);
		if (!args) throw new Error("no card");
		const bus = new EventBus();
		expect(await raiseEnvCard(handle, bus, args)).toBe(true);
		expect(await raiseEnvCard(handle, bus, args)).toBe(false);
		const rows = await handle.db
			.select()
			.from(brainActions)
			.where(eq(brainActions.tool, ENV_ALLOW_TOOL));
		expect(rows.length).toBe(1);
		expect(rows[0]?.status).toBe("held");
		const text = describeHeld(rows[0] as never);
		expect(text.title).toContain("dev environment of p");
		expect(text.detail).toContain(".envrc (sha256 ");
		expect(text.detail).toContain('"bun install"');
		expect(text.detail).toContain(args.commit);
		expect(describeEnvCard(args as never).detail).toContain(
			"env-build sandbox",
		);
	});

	test("only an answerable refusal makes a card", async () => {
		expect(envCardArgs("p", config, { kind: "none" })).toBeNull();
		expect(
			envCardArgs("p", config, {
				kind: "refused",
				code: "env_build_failed",
				reason: "x",
				fix: "y",
				commit: "c",
			}),
		).toBeNull();
	});

	test("approving records the approval via the card, for that exact content", async () => {
		const args = envCardArgs("p", config, await resolve());
		if (!args) throw new Error("no card");
		const stale = await applyEnvCard(
			{ mfwHome, root, config: { setup: ["npm ci"] } },
			args as never,
			true,
		);
		expect(stale.ok).toBe(false);
		expect(new EnvTrustStore(mfwHome).read(root)).toBeNull();
		expect(
			await applyEnvCard({ mfwHome, root, config }, args as never, true),
		).toEqual({
			ok: true,
		});
		const rec = new EnvTrustStore(mfwHome).read(root);
		expect([rec?.state, rec?.via, rec?.commit]).toEqual([
			"allowed",
			"card",
			args.commit,
		]);
		const after = await resolve();
		expect(after.kind === "refused" && after.code).toBe("env_not_built");
	});

	test("declining denies", async () => {
		const args = envCardArgs("p", config, {
			kind: "refused",
			code: "env_not_approved",
			reason: "",
			fix: "",
			commit: (await git(["rev-parse", "HEAD"], root)).stdout,
			status: {
				state: "not_approved",
				detection: { kind: "direnv", files: [], ignored: [] },
			},
		});
		if (!args) throw new Error("no card");
		await applyEnvCard({ mfwHome, root, config }, args as never, false);
		expect(new EnvTrustStore(mfwHome).read(root)?.state).toBe("denied");
	});
});

describe("deciding the card through the brain's held actions", () => {
	test("approve applies it; a stale answer fails it; it never counts against the breaker", async () => {
		const seen: boolean[] = [];
		let answer: { ok: true } | { ok: false; message: string } = { ok: true };
		const u = await brainUnit({
			envDecision: async (_args, approved) => {
				seen.push(approved);
				return answer;
			},
		});
		const insert = (id: string) =>
			u.handle.db.insert(brainActions).values({
				id,
				idemKey: `env_allow:${id}`,
				sessionId: "dev-env",
				turnRunId: "env-x",
				tool: ENV_ALLOW_TOOL,
				args: {
					project: "unit",
					commit: "c".repeat(40),
					source: "direnv",
					files: [],
					configHash: "h",
				},
				status: "held",
				effects: {
					rights: { actionClass: "host_executed_merge", cause: "default" },
				},
				createdAt: new Date(),
			});
		await insert("env-1");
		expect(
			(
				await u.runtime.actions.resolveHeld({
					by: OWNER,
					actionId: "env-1",
					approve: true,
				})
			).status,
		).toBe("applied");
		answer = { ok: false, message: "the files changed" };
		await insert("env-2");
		const stale = await u.runtime.actions.resolveHeld({
			by: OWNER,
			actionId: "env-2",
			approve: true,
		});
		expect(stale.status).toBe("failed");
		expect(stale.rejection?.message).toContain("the files changed");
		await insert("env-3");
		expect(
			(
				await u.runtime.actions.resolveHeld({
					by: OWNER,
					actionId: "env-3",
					approve: false,
				})
			).status,
		).toBe("rejected");
		expect(seen).toEqual([true, true, false]);
	});
});

describe("what the card says the evaluation reaches", () => {
	test("a nix-based source: the nix daemon is outside the proxy", async () => {
		const { envReachStatement } = await import(
			"../src/containment/dev-env-card.ts"
		);
		const card = describeEnvCard({
			project: "p",
			commit: "c".repeat(40),
			source: "flake",
			files: [],
			configHash: "h",
		});
		for (const w of ["OUTSIDE the proxy", "loopback", "whole Nix store"]) {
			expect(card.detail).toContain(w);
		}
		expect(card.detail).not.toContain("network only through its proxy)");
		expect(envReachStatement("mise")).not.toContain("nix daemon");
	});
});

describe("answers the host cannot take are plain refusals, not crashes", () => {
	const row = (id: string, tool: string, args: Record<string, unknown>) => ({
		id,
		idemKey: `${tool}:${id}`,
		sessionId: "s",
		turnRunId: "t",
		tool,
		args,
		status: "held" as const,
		effects: {
			rights: { actionClass: "host_executed_merge", cause: "default" },
		},
		createdAt: new Date(),
	});

	test("a card that is gone is `missing`, with no id in its words", async () => {
		const { HeldCardError } = await import("../src/brain-runtime/actions.ts");
		const u = await brainUnit({});
		const error = await u.runtime.actions
			.resolveHeld({
				by: OWNER,
				actionId: "01M891VE4BKFYWVPE6548N9MZD",
				approve: true,
			})
			.catch((e) => e);
		expect(error).toBeInstanceOf(HeldCardError);
		expect(error.code).toBe("missing");
		expect(error.message).not.toContain("01M891VE4BKFYWVPE6548N9MZD");
	});

	test("a short commit id on an environment card is `invalid`, and the card stays held", async () => {
		const { HeldCardError } = await import("../src/brain-runtime/actions.ts");
		const { EnvSourceError } = await import(
			"../src/containment/dev-env-sources.ts"
		);
		const u = await brainUnit({
			envDecision: async () => {
				throw new EnvSourceError(
					"5e1d0c4a9b3f1c27 is not a full commit id",
					"resolve it first",
					"short_commit",
				);
			},
		});
		await u.handle.db.insert(brainActions).values(
			row("env-short", ENV_ALLOW_TOOL, {
				project: "p",
				commit: "5e1d0c4a9b3f1c27",
				source: "mise",
				files: [],
				configHash: "h",
			}),
		);
		const error = await u.runtime.actions
			.resolveHeld({ by: OWNER, actionId: "env-short", approve: true })
			.catch((e) => e);
		expect(error).toBeInstanceOf(HeldCardError);
		expect(error.code).toBe("invalid");
		expect(error.message).not.toMatch(/5e1d0c4a|INTERNAL|full commit id/);
		const [after] = await u.handle.db
			.select()
			.from(brainActions)
			.where(eq(brainActions.id, "env-short"));
		expect(after?.status).toBe("held");
	});

	test("a merge card whose job is gone is `stale`, and the card stays held", async () => {
		const { HeldCardError } = await import("../src/brain-runtime/actions.ts");
		const { HOST_MERGE_TOOL } = await import("../src/merge-gate.ts");
		const u = await brainUnit({});
		await u.handle.db.insert(brainActions).values(
			row("merge-gone", HOST_MERGE_TOOL, {
				runId: "r",
				branch: "b",
				target: "main",
				paths: [".envrc"],
			}),
		);
		const error = await u.runtime.actions
			.resolveHeld({ by: OWNER, actionId: "merge-gone", approve: true })
			.catch((e) => e);
		expect(error).toBeInstanceOf(HeldCardError);
		expect(error.code).toBe("stale");
		expect(error.message).not.toContain("merge-gone");
		const [after] = await u.handle.db
			.select()
			.from(brainActions)
			.where(eq(brainActions.id, "merge-gone"));
		expect(after?.status).toBe("held");
	});

	// Every plain Error that could leave `resolveHeld` for a card on the desk.
	const goodCommit = "d".repeat(40);
	const envArgs = (commit: string) => ({
		project: "p",
		commit,
		source: "mise",
		files: [],
		configHash: "h",
	});
	/** Resolve one card; the error it threw, and the card's status afterwards. */
	const refused = async (
		u: Awaited<ReturnType<typeof brainUnit>>,
		id: string,
		approve: boolean,
	) => {
		const { HeldCardError } = await import("../src/brain-runtime/actions.ts");
		const { PLAIN_SENTENCES } = await import("../src/lead/plain-errors.ts");
		const error = await u.runtime.actions
			.resolveHeld({ by: OWNER, actionId: id, approve })
			.then(
				() => null,
				(e) => e,
			);
		expect(error).toBeInstanceOf(HeldCardError);
		expect(PLAIN_SENTENCES.has(error.message)).toBe(true);
		const [after] = await u.handle.db
			.select()
			.from(brainActions)
			.where(eq(brainActions.id, id));
		return { code: error.code as string, status: after?.status };
	};

	test("approving an incomplete environment card through the real applyEnvCard is `invalid`, and it stays held", async () => {
		const u = await brainUnit({
			envDecision: (args, ok) =>
				applyEnvCard({ mfwHome, root, config }, args, ok),
		});
		await u.handle.db
			.insert(brainActions)
			.values(row("env-inc", ENV_ALLOW_TOOL, envArgs("5e1d0c4a9b3f1c27")));
		expect(await refused(u, "env-inc", true)).toEqual({
			code: "invalid",
			status: "held",
		});
	});

	test("a project folder that is gone is `missing` on approve", async () => {
		const u = await brainUnit({
			envDecision: (args, ok) =>
				applyEnvCard(
					{ mfwHome, root: join(base, "no-such-project"), config },
					args,
					ok,
				),
		});
		await u.handle.db
			.insert(brainActions)
			.values(row("env-noroot", ENV_ALLOW_TOOL, envArgs(goodCommit)));
		expect(await refused(u, "env-noroot", true)).toEqual({
			code: "missing",
			status: "held",
		});
	});

	test("any other failure while recording an environment approval is a typed conflict", async () => {
		const u = await brainUnit({
			envDecision: async () => {
				throw new Error("EACCES: the approvals store cannot be written");
			},
		});
		await u.handle.db
			.insert(brainActions)
			.values(row("env-eacces", ENV_ALLOW_TOOL, envArgs(goodCommit)));
		expect((await refused(u, "env-eacces", true)).code).toBe("stale");
	});

	// Each cause gets its own sentence, through the real applyEnvCard on a real repository.
	describe("a refused approval says what is actually wrong", () => {
		const approve = async (
			over: Record<string, unknown>,
			at: string = root,
		): Promise<{ code: string; message: string }> => {
			const u = await brainUnit({
				envDecision: (args, ok) =>
					applyEnvCard({ mfwHome, root: at, config }, args, ok),
			});
			await u.handle.db
				.insert(brainActions)
				.values(
					row("env-why", ENV_ALLOW_TOOL, { ...envArgs(goodCommit), ...over }),
				);
			const e = await u.runtime.actions
				.resolveHeld({ by: OWNER, actionId: "env-why", approve: true })
				.then(
					() => null,
					(x) => x as { code: string; message: string },
				);
			if (!e) throw new Error("not refused");
			expect((await u.runtime.actions.heldActions()).map((h) => h.id)).toEqual([
				"env-why",
			]);
			return { code: e.code, message: e.message };
		};

		test("a full commit that does not exist here", async () => {
			expect(await approve({ commit: "f".repeat(40) })).toEqual({
				code: "missing",
				message: "That commit doesn’t exist here.",
			});
		});

		for (const commit of ["5e1d0c4a9b3f1c27", undefined])
			test(`a short or missing commit (${commit ?? "none"}) is the incomplete one`, async () => {
				expect((await approve({ commit })).message).toContain(
					"incomplete commit",
				);
			});

		for (const [name, make] of [
			["no .git at all", (dir: string) => mkdirSync(dir, { recursive: true })],
			[
				"a .git that is not a repository",
				(dir: string) => mkdirSync(join(dir, ".git"), { recursive: true }),
			],
		] as const)
			test(`a project folder with ${name}`, async () => {
				const dir = join(base, `bare-${name.replace(/\W+/g, "-")}`);
				make(dir);
				expect(await approve({}, dir)).toEqual({
					code: "stale",
					message: "I can’t read this project’s history right now.",
				});
			});

		test("a folder that is only part of another repository has no history of its own", async () => {
			const dir = join(root, "nested");
			mkdirSync(dir, { recursive: true });
			expect((await approve({}, dir)).message).toBe(
				"I can’t read this project’s history right now.",
			);
		});

		test("an environment file the host will not hash is neither", async () => {
			const other = join(base, "linked");
			mkdirSync(other, { recursive: true });
			await git(["init", "-q", "-b", "main", "."], other);
			symlinkSync("/etc/hostname", join(other, ".envrc"));
			await git(["add", "-A"], other);
			await git(
				["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "l"],
				other,
			);
			const commit = (await git(["rev-parse", "HEAD"], other)).stdout.trim();
			expect((await approve({ commit }, other)).message).toStartWith(
				"I couldn’t record that answer for the environment",
			);
		});
	});

	// Declining approves nothing, so it always clears the card, recorded or not.
	const declines: [string, () => Parameters<typeof brainUnit>[0], string][] = [
		[
			"an incomplete commit",
			() => ({
				envDecision: (args, ok) =>
					applyEnvCard({ mfwHome, root, config }, args, ok),
			}),
			"5e1d0c4a9b3f1c27",
		],
		[
			"a project folder that is gone",
			() => ({
				envDecision: (args, ok) =>
					applyEnvCard(
						{ mfwHome, root: join(base, "no-such-project"), config },
						args,
						ok,
					),
			}),
			"d".repeat(40),
		],
		[
			"a store that cannot be written",
			() => ({
				envDecision: async () => {
					throw new Error("EACCES: the approvals store cannot be written");
				},
			}),
			"d".repeat(40),
		],
		[
			"a record that says it failed",
			() => ({
				envDecision: async () => ({ ok: false as const, message: "no" }),
			}),
			"d".repeat(40),
		],
		["a daemon that cannot record at all", () => ({}), "d".repeat(40)],
	];
	for (const [name, options, commit] of declines)
		test(`declining clears the card despite ${name}, and says it was not written down`, async () => {
			const u = await brainUnit(options());
			await u.handle.db
				.insert(brainActions)
				.values(row("env-no", ENV_ALLOW_TOOL, envArgs(commit)));
			const out = await u.runtime.actions.resolveHeld({
				by: OWNER,
				actionId: "env-no",
				approve: false,
			});
			expect(out.status).toBe("rejected");
			expect(out.unrecorded).toBe(true);
			expect(out.rejection?.code).toBe("owner_declined");
			expect(await u.runtime.actions.heldActions()).toEqual([]);
		});

	// The saved answer and the card are one answer: two at once may not each leave half.
	for (const first of [true, false])
		for (const delays of [
			{ yes: 40, no: 1 },
			{ yes: 1, no: 40 },
		])
			test(`approving and declining at once (${first ? "yes" : "no"} sent first, a yes taking ${delays.yes} ms to save) leaves the saved answer and the card agreeing`, async () => {
				const saved: boolean[] = [];
				const u = await brainUnit({
					envDecision: async (_args, approved) => {
						await Bun.sleep(approved ? delays.yes : delays.no);
						saved.push(approved);
						return { ok: true };
					},
				});
				await u.handle.db
					.insert(brainActions)
					.values(row("env-race", ENV_ALLOW_TOOL, envArgs(goodCommit)));
				const answer = (approve: boolean) =>
					u.runtime.actions.resolveHeld({
						by: OWNER,
						actionId: "env-race",
						approve,
					});
				const outs = await Promise.all([answer(first), answer(!first)]);
				const [after] = await u.handle.db
					.select()
					.from(brainActions)
					.where(eq(brainActions.id, "env-race"));
				// One answer was taken: it is the only one saved, and it is the card's.
				expect(outs.filter((o) => o.alreadyResolved)).toHaveLength(1);
				expect(saved).toEqual([first]);
				expect(after?.status).toBe(first ? "applied" : "rejected");
				expect(outs.map((o) => o.status)).toEqual([
					after?.status as never,
					after?.status as never,
				]);
			});

	test("one card's slow answer does not hold up another's", async () => {
		const order: string[] = [];
		const u = await brainUnit({
			envDecision: async (args) => {
				await Bun.sleep(args.project === "slow" ? 60 : 1);
				order.push(String(args.project));
				return { ok: true };
			},
		});
		for (const project of ["slow", "quick"])
			await u.handle.db.insert(brainActions).values(
				row(`env-${project}`, ENV_ALLOW_TOOL, {
					...envArgs(goodCommit),
					project,
				}),
			);
		await Promise.all(
			["slow", "quick"].map((p) =>
				u.runtime.actions.resolveHeld({
					by: OWNER,
					actionId: `env-${p}`,
					approve: false,
				}),
			),
		);
		expect(order).toEqual(["quick", "slow"]);
	});

	test("a refusal that was recorded says nothing about writing", async () => {
		const u = await brainUnit({ envDecision: async () => ({ ok: true }) });
		await u.handle.db
			.insert(brainActions)
			.values(row("env-yes", ENV_ALLOW_TOOL, envArgs(goodCommit)));
		const out = await u.runtime.actions.resolveHeld({
			by: OWNER,
			actionId: "env-yes",
			approve: false,
		});
		expect(out.status).toBe("rejected");
		expect(out.unrecorded).toBeUndefined();
	});

	test("declining a merge card that has lost its job clears it", async () => {
		const { HOST_MERGE_TOOL } = await import("../src/merge-gate.ts");
		const u = await brainUnit({});
		await u.handle.db.insert(brainActions).values(
			row("merge-lost", HOST_MERGE_TOOL, {
				runId: "r",
				branch: "b",
				target: "main",
				paths: [".envrc"],
			}),
		);
		const out = await u.runtime.actions.resolveHeld({
			by: OWNER,
			actionId: "merge-lost",
			approve: false,
		});
		expect(out.status).toBe("rejected");
		expect(await u.runtime.actions.heldActions()).toEqual([]);
	});

	test("a stored card for a tool the host does not know is `invalid`, and it stays held", async () => {
		const u = await brainUnit({});
		await u.handle.db
			.insert(brainActions)
			.values(row("odd", "launch_rockets", {}));
		expect(await refused(u, "odd", true)).toEqual({
			code: "invalid",
			status: "held",
		});
	});
});
