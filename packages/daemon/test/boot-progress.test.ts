import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { boot } from "../src/boot.ts";
import { BootProgress, type StartingView } from "../src/boot-progress.ts";
import type { DeskNotice } from "../src/desk-notices.ts";
import { git } from "../src/git.ts";
import { type Logger, silentLogger } from "../src/log.ts";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	for (const c of cleanups.splice(0).reverse()) await c();
});

async function temp(prefix: string): Promise<string> {
	const path = await mkdtemp(join(tmpdir(), prefix));
	cleanups.push(() => rm(path, { recursive: true, force: true }));
	return path;
}

async function repo(): Promise<string> {
	const root = await temp("mfw-boot-progress-repo-");
	await git(["init", "-q", "-b", "main", "."], root);
	await git(["config", "user.email", "t@t"], root);
	await git(["config", "user.name", "t"], root);
	await writeFile(join(root, "app.ts"), "export const ok = true;\n");
	await git(["add", "-A"], root);
	await git(["commit", "-qm", "init"], root);
	return root;
}

const notice = (project: string): DeskNotice => ({
	id: "n",
	kind: "unopened",
	project,
	message: "mfw could not open this project.",
	consequence: "Nothing runs.",
	quotes: [],
});

const states = (view: StartingView) =>
	view.projects.map((p) => `${p.name}:${p.state}`);

describe("where a start is", () => {
	test("each project waits, is checked in turn and keeps what came of it", () => {
		let now = 1_000;
		const progress = new BootProgress(() => now);
		progress.list(["a", "b", "c"]);
		expect(progress.view()).toEqual({
			stage: "preparing",
			seconds: 0,
			projects: ["a", "b", "c"].map((name) => ({
				name,
				state: "waiting",
				opening: false,
				seconds: null,
				notice: null,
			})),
		});
		now += 2_000;
		const first = progress.check(0);
		now += 3_000;
		expect(progress.view().stage).toBe("checking");
		expect(progress.view().seconds).toBe(5);
		expect(progress.view().projects[0]).toMatchObject({
			state: "checking",
			opening: false,
			seconds: 3,
		});
		first.repositoryChecked();
		// The repository passing is not the project passing: it is still being opened.
		expect(progress.view().projects[0]).toMatchObject({
			state: "checking",
			opening: true,
		});
		first.passed();
		now += 60_000;
		expect(progress.view().projects[0]).toMatchObject({
			state: "checked",
			opening: false,
			seconds: 3,
		});
		const second = progress.check(1);
		second.failed(notice("b"));
		expect(progress.view().projects[1]).toMatchObject({
			state: "failed",
			notice: notice("b"),
		});
		expect(states(progress.view())).toEqual([
			"a:checked",
			"b:failed",
			"c:waiting",
		]);
		progress.finishing();
		expect(progress.view().stage).toBe("finishing");
	});

	test("two entries of one name are told apart", () => {
		const progress = new BootProgress(() => 0);
		progress.list(["a", "a"]);
		progress.check(0).passed();
		progress.check(1).failed(notice("a"));
		expect(states(progress.view())).toEqual(["a:checked", "a:failed"]);
	});

	test("a view is a copy: reading it later changes nothing already read", () => {
		const progress = new BootProgress(() => 0);
		progress.list(["a"]);
		const before = progress.view();
		progress.check(0).passed();
		expect(states(before)).toEqual(["a:waiting"]);
	});
});

/** Every view as boot reported a step: what a reader would have been told then. */
class Recorded extends BootProgress {
	readonly seen: { step: string; view: StartingView }[] = [];
	private note(step: string) {
		this.seen.push({ step, view: this.view() });
	}
	override list(names: readonly string[]) {
		super.list(names);
		this.note("list");
	}
	override check(index: number) {
		const check = super.check(index);
		this.note(`check ${index}`);
		return {
			repositoryChecked: () => {
				check.repositoryChecked();
				this.note(`repository ${index}`);
			},
			passed: () => {
				check.passed();
				this.note(`passed ${index}`);
			},
			failed: (n: DeskNotice) => {
				check.failed(n);
				this.note(`failed ${index}`);
			},
		};
	}
	override finishing() {
		super.finishing();
		this.note("finishing");
	}
}

interface Line {
	msg: string;
	fields: Record<string, unknown>;
}

/** A logger that keeps what was said, children included. */
function capturing(lines: Line[]): Logger {
	const base = silentLogger();
	const make = (bound: Record<string, unknown>): Logger => {
		const keep = (a: unknown, b?: unknown) => {
			const fields = typeof a === "string" ? {} : (a as object);
			lines.push({
				msg: String(typeof a === "string" ? a : b),
				fields: { ...bound, ...fields },
			});
		};
		return new Proxy(base, {
			get(target, prop) {
				if (prop === "child")
					return (more: Record<string, unknown>) => make({ ...bound, ...more });
				if (prop === "info" || prop === "warn" || prop === "error") return keep;
				return Reflect.get(target, prop);
			},
		});
	};
	return make({});
}

describe("what boot reports", () => {
	test("each project in order, a failed one with its reason, and a slow check in the log", async () => {
		const home = await temp("mfw-boot-progress-home-");
		const [first, third] = [await repo(), await repo()];
		const second = await temp("mfw-boot-progress-not-git-");
		await mkdir(join(second, "src"));
		const progress = new Recorded();
		const lines: Line[] = [];
		const booting = boot({
			mfwHome: home,
			projects: [
				{ name: "one", root: first },
				{ name: "two", root: second },
				{ name: "three", root: third },
			],
			autostart: false,
			log: capturing(lines),
			progress,
			stillCheckingEveryMs: 1,
		});
		// Listed before the first await: a reader never finds an empty list.
		expect(states(progress.view())).toEqual([
			"one:waiting",
			"two:waiting",
			"three:waiting",
		]);
		const orchestrator = await booting;
		cleanups.push(() => orchestrator.shutdown());
		expect(progress.seen.map((s) => s.step)).toEqual([
			"list",
			"check 0",
			"repository 0",
			"passed 0",
			"check 1",
			"failed 1",
			"check 2",
			"repository 2",
			"passed 2",
			"finishing",
		]);
		const at = (step: string) =>
			states(progress.seen.find((s) => s.step === step)?.view as StartingView);
		expect(at("check 1")).toEqual([
			"one:checked",
			"two:checking",
			"three:waiting",
		]);
		expect(at("finishing")).toEqual([
			"one:checked",
			"two:failed",
			"three:checked",
		]);
		// The reason on the starting screen is the very notice the desk shows after.
		const failed = progress.view().projects[1]?.notice;
		expect(failed?.kind).toBe("unopened");
		expect(orchestrator.notices()).toContainEqual(failed as DeskNotice);
		expect(orchestrator.list().map((p) => p.name)).toEqual(["one", "three"]);
		// A check that takes a while says so in the log, with the project and how long.
		const still = lines.filter(
			(l) => l.msg === "attaching: still being checked",
		);
		expect(still.length).toBeGreaterThan(0);
		expect(typeof still[0]?.fields.seconds).toBe("number");
		expect(["one", "two", "three"]).toContain(
			still[0]?.fields.project as string,
		);
		// And it stops saying so once the check is over.
		const count = lines.length;
		await Bun.sleep(30);
		expect(
			lines.slice(count).filter((l) => l.msg.includes("still being checked")),
		).toEqual([]);
	}, 60_000);
});
