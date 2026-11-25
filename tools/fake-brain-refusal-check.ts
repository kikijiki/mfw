/**
 * Proves the scripted chat model cannot be switched on in a real install: the
 * built app is launched the way production launches it, in a throwaway home
 * WITHOUT the `.fake-brain-ok` marker, with MFW_FAKE_BRAIN=1 in its
 * environment. It must warn at boot, and a question must be answered from the
 * records with the fake never called (its call counter file never appears).
 *
 * The server's PATH holds only git, bwrap, flock and bun, so no model CLI can be
 * found even if a route were taken: nothing here can reach a real provider.
 *
 *   bun run tools/fake-brain-refusal-check.ts   (after `MFW_BASE_PATH=/ bun run build` in apps/start)
 */
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { freePort, startDevServer, trpc } from "./screenshots/server.ts";

const ROOT = resolve(import.meta.dir, "..");
mkdirSync(join(ROOT, ".work"), { recursive: true });
const work = mkdtempSync(join(ROOT, ".work", "fake-refusal-"));
const home = join(work, "mfw-home");
const repo = join(work, "repo");
const calls = join(work, "calls.txt");
const log = join(work, "server.log");
mkdirSync(home, { recursive: true });
mkdirSync(repo, { recursive: true });

const which = (cmd: string) => {
	const r = spawnSync("sh", ["-c", `command -v ${cmd}`], { encoding: "utf8" });
	return r.status === 0 ? dirname(r.stdout.trim()) : "";
};
const git = (...args: string[]) =>
	spawnSync(
		"git",
		[
			"-C",
			repo,
			"-c",
			"user.name=t",
			"-c",
			"user.email=t@example.com",
			...args,
		],
		{ encoding: "utf8" },
	);
git("init", "-q", "-b", "main");
writeFileSync(join(repo, "README.md"), "x\n");
git("add", ".");
git("commit", "-q", "-m", "init");

let failed = 0;
const check = (ok: boolean, what: string) => {
	console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
	if (!ok) failed++;
};

const port = await freePort();
const server = await startDevServer({
	appDir: join(ROOT, "apps", "start"),
	port,
	built: true,
	logFile: log,
	env: {
		MFW_HOME: home,
		HOME: work,
		TZ: "UTC",
		PATH: [which("bun"), which("git"), which("bwrap"), which("flock")]
			.filter(Boolean)
			.join(":"),
		MFW_FAKE_BRAIN: "1",
		MFW_FAKE_BRAIN_CALLS: calls,
	},
});
try {
	await trpc(server.base, "system.addProject", {
		name: "refusal-check",
		root: repo,
		integrationBranch: "main",
		template: "mfw-default",
		schedulerAutostart: false,
		maxConcurrent: 1,
	});
	await trpc(server.base, "settings.update", {
		project: "refusal-check",
		patch: {
			brain: {
				routes: [
					{
						provider: "claude-cli",
						model: "claude-sonnet-4-5",
						effort: "high",
					},
				],
				heartbeatMin: 60 * 24 * 30,
			},
		},
	});
	await Bun.sleep(1500);
	const text = readFileSync(log, "utf8");
	check(
		/MFW_FAKE_BRAIN=1 is ignored/.test(text),
		"boot log warns that MFW_FAKE_BRAIN=1 is ignored without the marker file",
	);
	check(
		!/answered by the scripted fake model/.test(text),
		"boot log does NOT say chat is answered by the fake",
	);
	await trpc(server.base, "brain.chatAsk", {
		project: "refusal-check",
		text: "how are things looking",
		key: `refusal-${Date.now()}`,
	});
	let answer: { source?: string; reason?: string } | undefined;
	for (let i = 0; i < 60 && !answer; i++) {
		const t = await trpc<{
			entries: { kind: string; source?: string; reason?: string }[];
		}>(server.base, "brain.chatThread", { project: "refusal-check" }, "query");
		answer = t.entries.find((e) => e.kind === "answer");
		if (!answer) await Bun.sleep(250);
	}
	check(
		answer?.source === "records",
		`the answer is from the records, not a model (source ${answer?.source}, reason ${answer?.reason})`,
	);
	check(
		!existsSync(calls),
		"the fake model was never called (its call counter file does not exist)",
	);
	// the same home WITH the marker is the positive control: the fake is then on.
	console.log(`(answer reason: ${answer?.reason})`);
} finally {
	await server.stop();
	rmSync(work, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
