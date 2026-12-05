/**
 * Approvals and pins made before mfw followed links as the programs do. One
 * that covers less than is evaluated for the same commit no longer reads as
 * approved: the owner is asked once, and told why. One that covers the same
 * stays as it is. Everything is a throwaway repository.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	chmodSync,
	mkdirSync,
	readFileSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { deflateSync } from "node:zlib";
import { openProjectDb } from "@mfw/db/client";
import { EventBus } from "@mfw/db/eventlog";
import { removeTemps, temp } from "../../board-core/test/support/outside.ts";
import { repository } from "../../board-core/test/support/partial-clone.ts";
import { buildDevEnv } from "../src/containment/dev-env-cache.ts";
import {
	applyEnvCard,
	describeEnvCard,
	envCardArgs,
	raiseEnvCard,
} from "../src/containment/dev-env-card.ts";
import { resolveDevEnv } from "../src/containment/dev-env-resolve.ts";
import {
	allowEnv,
	EnvTrustStore,
	envProtection,
	envProtectionNow,
	envStatusAt,
} from "../src/containment/dev-env-trust.ts";
import {
	buildExecPin,
	type ExecPin,
	gitBlobId,
	verifyExecPin,
} from "../src/containment/exec-pin.ts";
import { gitOk } from "../src/git.ts";
import { describeCard } from "../src/lead/cards.ts";
import { hostExecutedChange } from "../src/merge-gate.ts";

setDefaultTimeout(60_000);
afterEach(removeTemps);

async function repo(
	files: Record<string, string>,
	links: Record<string, string> = {},
) {
	const base = await temp("mfw-upgrade-");
	const root = await repository(join(base, "project"), files);
	for (const [name, target] of Object.entries(links)) {
		mkdirSync(dirname(join(root, name)), { recursive: true });
		symlinkSync(target, join(root, name));
	}
	for (const [name, text] of Object.entries(files)) {
		if (text.startsWith("#!")) chmodSync(join(root, name), 0o755);
	}
	await gitOk(["add", "-A"], root);
	await gitOk(["commit", "-qm", "links", "--allow-empty"], root);
	const mfwHome = join(base, "mfw");
	mkdirSync(mfwHome);
	return {
		base,
		root,
		mfwHome,
		store: new EnvTrustStore(mfwHome),
		commit: await gitOk(["rev-parse", "HEAD"], root),
	};
}

type Repo = Awaited<ReturnType<typeof repo>>;

const at = (r: Repo, commit = r.commit) => ({
	store: r.store,
	root: r.root,
	commit,
	setting: "auto" as const,
	config: undefined,
});

const allow = (r: Repo) =>
	allowEnv(r.store, { project: "p", via: "cli", ...at(r) });

/** The record as it was written before words were followed through links. */
async function asItWas(r: Repo, change: Record<string, unknown> = {}) {
	const record = await allow(r);
	await r.store.put({ ...record, referenced: [], discovered: [], ...change });
}

const resolved = (r: Repo) =>
	resolveDevEnv({
		mfwHome: r.mfwHome,
		project: "p",
		root: r.root,
		config: undefined,
		rev: r.commit,
		build: false,
	});

/** An evaluation that reports watching `paths`, as direnv does. */
async function evaluated(r: Repo, paths: string[]) {
	const watches = deflateSync(
		Buffer.from(
			JSON.stringify(paths.map((p) => ({ path: `/work/${p}`, exists: true }))),
		),
	).toString("base64url");
	const record = r.store.read(r.root);
	if (!record) throw new Error("not approved");
	await buildDevEnv({
		mfwHome: r.mfwHome,
		root: r.root,
		stateDir: join(r.root, ".mfw"),
		record,
		config: undefined,
		store: r.store,
		run: async () => ({
			ok: true,
			output: Buffer.from(JSON.stringify({ DIRENV_WATCHES: watches })),
			log: "",
			egress: null,
			sandboxPath: [],
			sandboxEnv: {},
		}),
		closure: () => ({ method: "nix-store", paths: [] }),
		gcRoots: async () => true,
	});
}

describe("an environment approval that covers less than is now followed", () => {
	test("is asked about once, saying why, and then stands", async () => {
		const r = await repo(
			{ ".envrc": "source lib/x.sh\n", "tools/x.sh": "export A=1\n" },
			{ lib: "tools" },
		);
		await asItWas(r);
		const status = await envStatusAt(at(r));
		expect(status.state).toBe("drifted");
		expect(status.state === "drifted" && status.narrower?.paths).toEqual([
			"tools/x.sh",
		]);

		const refusal = await resolved(r);
		expect(refusal.kind === "refused" && refusal.code).toBe("env_drifted");
		expect(refusal.kind === "refused" && refusal.reason).toMatch(
			/covers less.*tools\/x\.sh/s,
		);
		const args = envCardArgs("p", undefined, refusal);
		if (!args) throw new Error("no card");
		expect(describeEnvCard(args as never).detail).toMatch(
			/covers less.*tools\/x\.sh/s,
		);

		const handle = await openProjectDb(join(r.root, ".mfw"));
		try {
			const bus = new EventBus();
			// The card the old approval answered held the same commit and files.
			const { narrower, ...before } = args;
			expect(await raiseEnvCard(handle, bus, before as never)).toBe(true);
			expect(await raiseEnvCard(handle, bus, args)).toBe(true);
			expect(await raiseEnvCard(handle, bus, args)).toBe(false);
		} finally {
			handle.close();
		}

		expect(
			await applyEnvCard(
				{ mfwHome: r.mfwHome, root: r.root, config: undefined },
				args as never,
				true,
			),
		).toEqual({ ok: true });
		expect((await envStatusAt(at(r))).state).toBe("approved");
		expect(envProtection(r.store.read(r.root))("tools/x.sh")).toBe(true);
		expect(envCardArgs("p", undefined, await resolved(r))).toBeNull();
	});

	test("what it missed is protected at the merge while the owner is asked", async () => {
		const r = await repo(
			{ ".envrc": "source lib/x.sh\n", "tools/x.sh": "export A=1\n" },
			{ lib: "tools" },
		);
		await asItWas(r);
		const record = r.store.read(r.root);
		expect(envProtection(record)("tools/x.sh")).toBe(false);
		const protects = await envProtectionNow(r.store, record);
		expect(protects("tools/x.sh")).toBe(true);
		expect(protects(".envrc")).toBe(true);
		expect(protects("README.md")).toBe(false);
		writeFileSync(join(r.root, "tools/x.sh"), "export A=2\n");
		await gitOk(["commit", "-qam", "a run changes it"], r.root);
		const to = await gitOk(["rev-parse", "HEAD"], r.root);
		expect(
			(await hostExecutedChange(r.root, r.commit, to, protects))?.paths,
		).toEqual(["tools/x.sh"]);
		// Asking the same of an approval written now, or of none.
		await allow(r);
		const now = await envProtectionNow(r.store, r.store.read(r.root));
		expect(now("tools/x.sh")).toBe(true);
		expect((await envProtectionNow(r.store, null))("tools/x.sh")).toBe(false);
	});

	test("says so on the desk card", async () => {
		const card = describeCard(
			{
				id: "brain_decision:1",
				project: "p",
				kind: "brain_decision",
				severity: "attention",
				attention: "act",
				title: "t",
				detail: "d",
				ts: 1,
			} as never,
			{
				kind: "held",
				call: {
					flavour: "env_allow",
					args: {
						project: "p",
						commit: "abcdef0123456789",
						source: "direnv",
						files: [{ path: ".envrc", sha256: "ab".repeat(32) }],
						changed: [],
						narrower: { paths: ["tools/x.sh", "a‮” b"] },
						configHash: "h",
					},
				},
			},
		);
		expect(card.why).toContain("covers less");
		expect(card.why).not.toContain("changed since");
		const listed = card.quotes.find((q) => q.label.includes("did not cover"));
		expect(listed?.text).toContain("tools/x.sh");
		expect(listed?.text).not.toContain("‮");
		expect(card.options[0]?.consequence).toContain("covers");
	});

	test("is asked about where an evaluation watched a file behind a link", async () => {
		const r = await repo(
			{ ".envrc": "use_things\n", "tools/x.sh": "export A=1\n" },
			{ lib: "tools" },
		);
		await allow(r);
		await evaluated(r, ["lib/x.sh"]);
		const record = r.store.read(r.root);
		if (!record) throw new Error("gone");
		expect((await envStatusAt(at(r))).state).toBe("approved");
		await r.store.put({ ...record, discovered: [] });

		const status = await envStatusAt(at(r));
		expect(status.state === "drifted" && status.narrower?.paths).toEqual([
			"tools/x.sh",
		]);
		// Allowed again, the cached evaluation is the same one: its watched files
		// come with the approval, so it is not asked a second time.
		await allow(r);
		expect((await envStatusAt(at(r))).state).toBe("approved");
		expect(r.store.read(r.root)?.discovered.map((f) => f.path)).toEqual([
			"tools/x.sh",
		]);
	});

	test("stands where it covers the same", async () => {
		const r = await repo(
			{
				".envrc": "source scripts/a.sh\nsource lib/x.sh\n",
				"scripts/a.sh": "a\n",
			},
			{ gone: "nowhere" },
		);
		await allow(r);
		await evaluated(r, [".envrc", "scripts/a.sh"]);
		expect((await envStatusAt(at(r))).state).toBe("approved");
		// More than is needed is no less.
		const record = r.store.read(r.root);
		if (!record) throw new Error("gone");
		await r.store.put({
			...record,
			referenced: [...record.referenced, "other"],
		});
		expect((await envStatusAt(at(r))).state).toBe("approved");
	});

	test("is asked about where the approved commit can no longer be read", async () => {
		const r = await repo({ ".envrc": "use flake\n" });
		await asItWas(r, { commit: `${"0".repeat(39)}1` });
		const status = await envStatusAt(at(r));
		expect(status.state).toBe("drifted");
		expect(status.state === "drifted" && status.narrower?.why).toContain(
			"cannot check",
		);
		// While the approved commit cannot be read, merge protection fails closed.
		const protects = await envProtectionNow(r.store, r.store.read(r.root));
		expect(protects("anything/at/all.sh")).toBe(true);
	});

	test("cannot be given at all where a word may lead back, and holds merges meanwhile", async () => {
		const r = await repo({
			".envrc": ". /tmp/../work/real/x.sh\n",
			"real/x.sh": "x\n",
		});
		const record = {
			version: 1 as const,
			project: "p",
			root: r.root,
			state: "allowed" as const,
			commit: r.commit,
			source: "direnv" as const,
			files: [
				{
					path: ".envrc",
					oid: gitBlobId(readFileSync(join(r.root, ".envrc"))),
					sha256: createHash("sha256")
						.update(readFileSync(join(r.root, ".envrc")))
						.digest("hex"),
				},
			],
			discovered: [],
			referenced: [],
			configHash: (
				await import("../src/containment/dev-env-trust.ts")
			).envConfigHash(undefined),
			at: new Date().toISOString(),
			via: "cli" as const,
		};
		await r.store.put(record);
		const status = await envStatusAt(at(r));
		expect(status.state).toBe("unsupported");
		expect(status.state === "unsupported" && status.reason).toContain(
			"cannot follow",
		);
		// Older approval whose envrc cannot be followed fails closed at merge too.
		const protects = await envProtectionNow(r.store, r.store.read(r.root));
		expect(protects("real/x.sh")).toBe(true);
	});

	test("re-approval survives fresh store instances (restart) without asking again", async () => {
		const r = await repo(
			{ ".envrc": "source lib/x.sh\n", "tools/x.sh": "export A=1\n" },
			{ lib: "tools" },
		);
		await asItWas(r);
		expect(
			(
				await envStatusAt({
					store: new EnvTrustStore(r.mfwHome),
					root: r.root,
					commit: r.commit,
					setting: "auto",
					config: undefined,
				})
			).state,
		).toBe("drifted");
		await allowEnv(new EnvTrustStore(r.mfwHome), {
			project: "p",
			root: r.root,
			commit: r.commit,
			setting: "auto",
			config: undefined,
			via: "cli",
		});
		// Fresh store instances simulate daemon restarts: stays approved.
		for (let i = 0; i < 3; i++) {
			const status = await envStatusAt({
				store: new EnvTrustStore(r.mfwHome),
				root: r.root,
				commit: r.commit,
				setting: "auto",
				config: undefined,
			});
			expect(status.state).toBe("approved");
		}
	});
});

/** A pin as it was written before: no mark of how the command was read. */
function pinOf(
	root: string,
	commit: string,
	tree: string,
	paths: string[],
	entry: string,
): ExecPin {
	return {
		commit,
		tree,
		mayChange: [],
		files: paths.map((path) => {
			const bytes = readFileSync(join(root, path));
			return {
				path,
				sha256: createHash("sha256").update(bytes).digest("hex"),
				blob: gitBlobId(bytes),
				mode: bytes.toString().startsWith("#!") ? 0o755 : 0o644,
				role: path === entry ? ("entry" as const) : ("source" as const),
			};
		}),
		external: [],
		tools: [],
	};
}

const PATH = `${dirname(process.execPath)}:${process.env.PATH ?? ""}`;

async function pinned(r: Repo, paths: string[]) {
	const tree = await gitOk(["rev-parse", "HEAD^{tree}"], r.root);
	const pin = pinOf(r.root, r.commit, tree, paths, paths[0] as string);
	for (const f of pin.files) {
		f.mode =
			(await import("node:fs")).statSync(join(r.root, f.path)).mode & 0o777;
	}
	return pin;
}

const verify = (r: Repo, pin: ExecPin, run?: string) =>
	verifyExecPin(pin, {
		root: r.root,
		gitCwd: r.root,
		rev: "HEAD",
		pathVar: PATH,
		...(run === undefined ? {} : { run }),
	});

describe("a pin that covers less than the command now runs", () => {
	const SCRIPT = "#!/usr/bin/env sh\n. ./lib.sh\n";

	test("no longer verifies, and says why", async () => {
		const r = await repo({ "run.sh": SCRIPT, "lib.sh": "A=1\n" });
		const built = await buildExecPin({
			root: r.root,
			run: "./run.sh",
			pathVar: PATH,
		});
		if (!built.ok) throw new Error(built.reason);
		const short: ExecPin = {
			...built.pin,
			analysis: undefined,
			files: built.pin.files.filter((f) => f.path !== "lib.sh"),
		};
		const said = await verify(r, short, "./run.sh");
		expect(!said.ok && said.code).toBe("covers_less");
		expect(!said.ok && said.reason).toMatch(/covers less.*lib\.sh/s);
		expect(!said.ok && said.fix).toContain("arm");
	});

	test("no longer verifies where the command cannot be pinned any more", async () => {
		const r = await repo(
			{
				"run.sh": "#!/usr/bin/env sh\n. ./hop/../env.sh\n",
				"env.sh": "a=1\n",
				"deep/env.sh": "b=1\n",
				"deep/inner/k": "k\n",
			},
			{ hop: "deep/inner" },
		);
		const pin = await pinned(r, ["run.sh", "env.sh"]);
		const built = await buildExecPin({
			root: r.root,
			run: "./run.sh",
			pathVar: PATH,
		});
		expect(built.ok).toBe(false);
		pin.external = [];
		const said = await verify(r, pin, "./run.sh");
		expect(!said.ok && said.code).toBe("covers_less");
		expect(!said.ok && said.reason).toMatch(/goes up .*from the symlink/s);
	});

	test("stays where it covers the same", async () => {
		const r = await repo({ "run.sh": SCRIPT, "lib.sh": "A=1\n" });
		const built = await buildExecPin({
			root: r.root,
			run: "./run.sh",
			pathVar: PATH,
		});
		if (!built.ok) throw new Error(built.reason);
		const { analysis, ...old } = built.pin;
		expect(analysis).toBe(2);
		expect((await verify(r, old as ExecPin, "./run.sh")).ok).toBe(true);
		expect((await verify(r, built.pin)).ok).toBe(true);
	});

	test("cannot be judged without its command, so it does not verify", async () => {
		const r = await repo({ "run.sh": SCRIPT, "lib.sh": "A=1\n" });
		const built = await buildExecPin({
			root: r.root,
			run: "./run.sh",
			pathVar: PATH,
		});
		if (!built.ok) throw new Error(built.reason);
		const said = await verify(r, { ...built.pin, analysis: undefined });
		expect(!said.ok && said.code).toBe("covers_less");
	});
});
