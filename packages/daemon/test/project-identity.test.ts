import { afterEach, describe, expect, test } from "bun:test";
import {
	cp,
	mkdir,
	mkdtemp,
	readFile,
	realpath,
	rename,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { boot } from "../src/boot.ts";
import { loadConfig } from "../src/config.ts";
import {
	CredentialStore,
	WorkloadSecretGrantStore,
} from "../src/credentials.ts";
import { git } from "../src/git.ts";
import { silentLogger } from "../src/log.ts";
import {
	projectBinding,
	projectRef,
	workloadSecretResolver,
} from "../src/project-binding.ts";
import { RunEngine } from "../src/run-engine.ts";
import type { Orchestrator, ProjectServices } from "../src/services.ts";
import { LOCAL_TRANSPORT } from "./support/local-transport.ts";

/**
 * A repository carries its identity in `.mfw/state/project.json`, so a copy, or
 * a clone of a repository that committed the file, claims the same id. Nothing
 * the host grants or owns may follow the id alone. These boot the real daemon.
 */

const dirs: string[] = [];
const running: Orchestrator[] = [];

afterEach(async () => {
	for (const o of running.splice(0)) await o.shutdown().catch(() => {});
	for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function temp(prefix: string): Promise<string> {
	const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
	dirs.push(dir);
	return dir;
}

async function repo(): Promise<string> {
	const root = await temp("mfw-id-repo-");
	await git(["init", "-q", "-b", "main", "."], root);
	await git(["config", "user.email", "t@t"], root);
	await git(["config", "user.name", "t"], root);
	await writeFile(join(root, "app.ts"), "export const x = 1;\n");
	await git(["add", "app.ts"], root);
	await git(["commit", "-qm", "init"], root);
	return root;
}

async function serve(home: string): Promise<Orchestrator> {
	const o = await boot({
		projects: (await loadConfig(home)).projects,
		log: silentLogger(),
		autostart: false,
		mfwHome: home,
	});
	running.push(o);
	return o;
}

async function stop(o: Orchestrator): Promise<void> {
	await o.shutdown();
	running.splice(running.indexOf(o), 1);
}

const REFUSED = /identity of a project this machine already knows at /;
const FRESH = /delete \.mfw\/state\/project\.json/;

async function refused(o: Orchestrator, name: string, root: string) {
	const error = await o.attach({ name, root }).then(
		() => null,
		(e: Error) => e,
	);
	expect(error?.message).toMatch(REFUSED);
	expect(error?.message).toMatch(FRESH);
	expect(o.list().some((s) => s.root === root)).toBe(false);
	expect(
		(await loadConfig(o.mfwHome)).projects.some((p) => p.root === root),
	).toBe(false);
}

/**
 * A newcomer attaches with nothing to ask, under an identity of its own: not
 * `known`'s id or binding, and granted nothing.
 */
async function startsAfresh(
	o: Orchestrator,
	name: string,
	root: string,
	known: ProjectServices,
): Promise<ProjectServices> {
	const svc = await o.attach({ name, root });
	expect(svc.projectId).not.toBe(known.projectId);
	expect(svc.projectRef).not.toBe(known.projectRef);
	expect(await identity(root)).toBe(svc.projectId);
	expect(await secretFor(o.mfwHome, svc)).toContain("is not approved");
	return svc;
}

const identity = async (root: string) =>
	JSON.parse(
		await readFile(join(root, ".mfw", "state", "project.json"), "utf8"),
	).id as string;

/** A grant as the owner writes it, and the credential it names. */
async function grant(
	home: string,
	entry: { projectId: string; root?: string },
): Promise<void> {
	await CredentialStore.at(home).setSecret("deploy", "s3cret");
	await WorkloadSecretGrantStore.at(home).put({
		id: "deploy-key",
		taskIds: null,
		environment: "DEPLOY_KEY",
		source: { kind: "secret", id: "deploy" },
		...entry,
	});
}

/** What a run of this desk gets for the grant, through the resolver boot installs. */
async function secretFor(home: string, svc: ProjectServices) {
	const resolve = workloadSecretResolver(
		WorkloadSecretGrantStore.at(home),
		CredentialStore.at(home),
		projectBinding(svc.projectId, svc.root),
	);
	return resolve({
		projectId: svc.projectRef,
		taskId: null,
		grantIds: ["deploy-key"],
	}).then(
		(r) => r.secretEnvironment.names().join(),
		(e: Error) => e.message,
	);
}

const hostNotes = async (svc: ProjectServices) =>
	(await svc.inbox.list()).filter((i) => i.kind === "host_grant");

describe("a copy never takes over a project's identity", () => {
	test("a copied folder gets an identity of its own while the original is attached, which is unaffected", async () => {
		const o = await serve(await temp("mfw-id-home-"));
		const original = await repo();
		const first = await o.attach({ name: "original", root: original });
		await grant(o.mfwHome, {
			projectId: first.projectId,
			root: original,
		});
		const copy = join(await temp("mfw-id-copy-"), "repo");
		await cp(original, copy, { recursive: true });
		await rm(join(copy, ".mfw", "daemon.lock"), { force: true });

		await startsAfresh(o, "copy", copy, first);
		expect(await secretFor(o.mfwHome, first)).toBe("DEPLOY_KEY");
		expect(await identity(original)).toBe(first.projectId);
	});

	test("a clone of a repository that committed project.json gets its own identity, keeps it, and leaves the original's alone", async () => {
		const home = await temp("mfw-id-home-");
		let o = await serve(home);
		const original = await repo();
		const first = await o.attach({ name: "original", root: original });
		await grant(home, { projectId: first.projectId, root: original });
		await git(["add", "-f", ".mfw/state/project.json"], original);
		await git(["commit", "-qm", "ship the identity"], original);
		const clone = join(await temp("mfw-id-clone-"), "repo");
		await git(["clone", "-q", original, clone], original, LOCAL_TRANSPORT);
		expect(await identity(clone)).toBe(first.projectId);

		await o.detach("original");
		const cloned = await startsAfresh(o, "clone", clone, first);
		await stop(o);
		o = await serve(home);
		expect(o.get("clone").projectRef).toBe(cloned.projectRef);
		// The original comes back as itself.
		const again = await o.attach({ name: "original", root: original });
		expect(again.projectRef).toBe(first.projectRef);
		expect(await secretFor(home, again)).toBe("DEPLOY_KEY");
	});

	test("a configured copy attaches at boot as itself, not as the original", async () => {
		const home = await temp("mfw-id-home-");
		let o = await serve(home);
		const original = await repo();
		const first = await o.attach({ name: "original", root: original });
		await o.detach("original");
		await stop(o);
		const copy = join(await temp("mfw-id-copy-"), "repo");
		await cp(original, copy, { recursive: true });
		await writeFile(
			join(home, "config.json"),
			JSON.stringify({ projects: [{ name: "copy", root: copy }] }),
		);
		o = await serve(home);
		expect(o.list().map((s) => s.name)).toEqual(["copy"]);
		expect(o.get("copy").projectRef).not.toBe(first.projectRef);
		expect(await identity(original)).toBe(first.projectId);
	});

	test("a grant alone claims its path: another folder with that id is refused", async () => {
		const o = await serve(await temp("mfw-id-home-"));
		const root = await repo();
		const id = crypto.randomUUID();
		await mkdir(join(root, ".mfw", "state"), { recursive: true });
		await writeFile(
			join(root, ".mfw", "state", "project.json"),
			JSON.stringify({ id, createdAt: 1 }),
		);
		await grant(o.mfwHome, { projectId: id, root: "/somewhere/else" });
		await refused(o, "planted", root);
	});

	test("moved: attaches under a new identity, and nothing is granted until granted again", async () => {
		const o = await serve(await temp("mfw-id-home-"));
		const original = await repo();
		const first = await o.attach({ name: "demo", root: original });
		await grant(o.mfwHome, { projectId: first.projectId, root: original });
		await o.detach("demo");
		const moved = `${original}-moved`;
		dirs.push(moved);
		await rename(original, moved);

		const fresh = await startsAfresh(o, "demo", moved, first);
		await grant(o.mfwHome, { projectId: fresh.projectId, root: moved });
		expect(await secretFor(o.mfwHome, fresh)).toBe("DEPLOY_KEY");
	});

	test("a symlinked path: one binding for both spellings, a grant must state the real one, and the daemon attaches through neither a link nor a repointed one", async () => {
		const o = await serve(await temp("mfw-id-home-"));
		const original = await repo();
		const link = join(await temp("mfw-id-links-"), "work");
		await symlink(original, link);
		expect(projectRef(projectBinding("id", link))).toBe(
			projectRef(projectBinding("id", original)),
		);
		const notItsRoot = /is not its root/;
		await expect(o.attach({ name: "demo", root: link })).rejects.toThrow(
			notItsRoot,
		);
		const svc = await o.attach({ name: "demo", root: original });
		// A record is compared as written: a link could be pointed elsewhere later.
		await grant(o.mfwHome, { projectId: svc.projectId, root: link });
		expect(await secretFor(o.mfwHome, svc)).toContain("is not approved");
		await o.detach("demo");

		const copy = join(await temp("mfw-id-copy-"), "repo");
		await cp(original, copy, { recursive: true });
		await rm(link);
		await symlink(copy, link);
		await expect(o.attach({ name: "demo", root: link })).rejects.toThrow();
		expect(o.list().map((s) => s.name)).toEqual([]);
	});

	test("a repository replaced by a symlink to where it went does not come back", async () => {
		const o = await serve(await temp("mfw-id-home-"));
		const original = await repo();
		await o.attach({ name: "demo", root: original });
		await o.detach("demo");
		const elsewhere = `${original}-elsewhere`;
		dirs.push(elsewhere);
		await rename(original, elsewhere);
		await symlink(elsewhere, original);
		await expect(o.attach({ name: "demo", root: original })).rejects.toThrow();
		await refused(o, "demo", elsewhere);
	});
});

describe("a run's remote machine belongs to the binding that asked for it", () => {
	test("a run recorded for another binding (a copied database) is not acted on", async () => {
		const engine = Object.create(RunEngine.prototype) as {
			deps: unknown;
			targetRef(run: unknown): Promise<unknown>;
		};
		engine.deps = {
			projectId: "mine",
			projectName: "demo",
			registry: { runDir: () => "/runs/r" },
		};
		const run = (executionTarget: string, targetProjectId: string) => ({
			id: "r",
			taskId: "T-1",
			attempt: 1,
			executionTarget,
			targetProjectId,
			targetLeaseRef: "runpod_x",
		});
		// A local run too: its processes and folder are the other repository's.
		for (const target of ["runpod", "ssh", "local"])
			await expect(engine.targetRef(run(target, "theirs"))).rejects.toThrow(
				"not touched from here",
			);
		for (const target of ["runpod", "local"])
			await expect(
				engine.targetRef(run(target, "mine")),
			).resolves.toBeDefined();
	});
});

describe("secret grants state the repository as well as the id", () => {
	test("a grant with the id only grants nothing, and the desk says what to grant again", async () => {
		const o = await serve(await temp("mfw-id-home-"));
		const root = await repo();
		const svc = await o.attach({ name: "demo", root });
		await grant(o.mfwHome, { projectId: svc.projectId });

		const answer = await secretFor(o.mfwHome, svc);
		expect(answer).toContain("is not approved");
		expect(answer).toContain(root);
		const [note, ...rest] = await hostNotes(svc);
		expect(rest).toEqual([]);
		expect(note?.detail).toContain("deploy-key");
		expect(note?.detail).toContain(root);

		await grant(o.mfwHome, { projectId: svc.projectId, root });
		expect(await secretFor(o.mfwHome, svc)).toBe("DEPLOY_KEY");
		expect(await hostNotes(svc)).toEqual([]);
	});

	test("a grant naming another repository grants nothing", async () => {
		const o = await serve(await temp("mfw-id-home-"));
		const root = await repo();
		const svc = await o.attach({ name: "demo", root });
		await grant(o.mfwHome, { projectId: svc.projectId, root: `${root}x` });
		expect(await secretFor(o.mfwHome, svc)).toContain("is not approved");
		expect(await hostNotes(svc)).toHaveLength(1);
	});

	test("a run recorded for another binding resolves nothing", async () => {
		const o = await serve(await temp("mfw-id-home-"));
		const root = await repo();
		const svc = await o.attach({ name: "demo", root });
		await grant(o.mfwHome, { projectId: svc.projectId, root });
		const resolve = workloadSecretResolver(
			WorkloadSecretGrantStore.at(o.mfwHome),
			CredentialStore.at(o.mfwHome),
			projectBinding(svc.projectId, root),
		);
		await expect(
			resolve({
				projectId: svc.projectId,
				taskId: null,
				grantIds: ["deploy-key"],
			}),
		).rejects.toThrow("another project");
	});
});

describe("the host ledger is filed under the binding", () => {
	test("a lease filed under the bare id is not the project's, and the desk says it still holds capacity", async () => {
		const o = await serve(await temp("mfw-id-home-"));
		const svc = await o.attach({ name: "demo", root: await repo() });
		await o.hostResources.putDefinition({
			id: "gpu",
			accounting: "slot",
			provisioning: "static",
			capacity: 1n,
			enabled: true,
			draining: false,
			version: 1n,
		});
		const { coordinator } = o.hostResources;
		const waiter = await coordinator.putWaiter({
			requestKey: "from-before",
			projectId: svc.projectId,
			claims: [o.hostResources.claimFor("gpu")],
		});
		const granted = await coordinator.tryGrant(waiter.id);
		if ("kind" in granted) throw new Error("unexpected hold");

		expect(await o.hostResources.resourcesHeldBy(svc.projectRef, "")).toEqual(
			[],
		);
		const [note] = await hostNotes(svc);
		expect(note?.detail).toContain("still hold");
		expect((await coordinator.store.lease(granted.id))?.state).toBe(
			"provisional",
		);
	});
});
