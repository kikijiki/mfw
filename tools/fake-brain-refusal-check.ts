/**
 * Proves the scripted chat model cannot be switched on in a real install: the
 * built app is launched the way production launches it, in throwaway homes,
 * with MFW_FAKE_BRAIN=1 in its environment.
 *
 *  - without the `.fake-brain-ok` marker, with an empty marker (all it once
 *    took), and with a marker that holds another boot's nonce, the server must
 *    REFUSE TO START and say why;
 *  - the positive control: with the marker holding the nonce that is in
 *    MFW_FAKE_BRAIN_NONCE it starts, says chat is answered by the fake, and the
 *    fake answers (its call counter file appears), so the three refusals above
 *    are refusals of the guard and not of a broken build.
 *
 * The server's PATH holds only git, bwrap, flock and bun, so no model CLI can be
 * found even if a route were taken: nothing here can reach a real provider.
 *
 *   bun run tools/fake-brain-refusal-check.ts   (after `MFW_BASE_PATH=/ bun run build` in apps/start)
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { freePort, startDevServer, trpc } from "./screenshots/server.ts";

const ROOT = resolve(import.meta.dir, "..");
const APP = join(ROOT, "apps", "start");
mkdirSync(join(ROOT, ".work"), { recursive: true });
const work = mkdtempSync(join(ROOT, ".work", "fake-refusal-"));
const repo = join(work, "repo");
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

const PATH = [which("bun"), which("git"), which("bwrap"), which("flock")]
	.filter(Boolean)
	.join(":");
const nonce = randomBytes(24).toString("hex");

/** A fresh throwaway home, with the marker holding `marker` (none when null). */
function scene(name: string, marker: string | null) {
	const home = join(work, name, "mfw-home");
	mkdirSync(home, { recursive: true });
	if (marker !== null) writeFileSync(join(home, ".fake-brain-ok"), marker);
	const calls = join(work, name, "calls.txt");
	const log = join(work, name, "server.log");
	const env = {
		MFW_HOME: home,
		HOME: join(work, name),
		TZ: "UTC",
		PATH,
		MFW_FAKE_BRAIN: "1",
		MFW_FAKE_BRAIN_CALLS: calls,
	};
	return { env, calls, log };
}

/** Start the built server and wait for it to exit by itself; null when it was still up after 30 s (it is then stopped). */
async function exitOf(
	env: Record<string, string>,
	log: string,
): Promise<number | null> {
	const port = await freePort();
	const fd = openSync(log, "a");
	const child = spawn("bun", [".output/server/index.mjs"], {
		cwd: APP,
		env: {
			...env,
			MFW_BASE_PATH: "/",
			HOST: "127.0.0.1",
			PORT: String(port),
			NITRO_PORT: String(port),
		},
		stdio: ["ignore", fd, fd],
	});
	closeSync(fd);
	const exited = new Promise<number>((ok) =>
		child.once("exit", (code) => ok(code ?? -1)),
	);
	const code = await Promise.race([exited, Bun.sleep(30_000).then(() => null)]);
	if (code === null) {
		child.kill("SIGKILL");
		await exited;
	}
	return code;
}

try {
	const refusals: [string, string | null, Record<string, string>][] = [
		["no marker", null, {}],
		["an empty marker and no nonce", "", {}],
		[
			"a marker holding another boot's nonce",
			nonce,
			{ MFW_FAKE_BRAIN_NONCE: randomBytes(24).toString("hex") },
		],
	];
	for (const [i, [what, marker, extra]] of refusals.entries()) {
		const s = scene(`refusal-${i}`, marker);
		const code = await exitOf({ ...s.env, ...extra }, s.log);
		const text = readFileSync(s.log, "utf8");
		check(
			code !== null && code !== 0,
			`${what}: the server refuses to start (exit ${code ?? "none, it stayed up"})`,
		);
		check(
			/FakeBrainRefused|does not hold the nonce in MFW_FAKE_BRAIN_NONCE/.test(
				text,
			),
			`${what}: the boot error says why`,
		);
		check(
			!/answered by the scripted fake model/.test(text) && !existsSync(s.calls),
			`${what}: the fake was neither enabled nor called`,
		);
	}

	// The positive control: this boot's nonce, in the variable and in the marker.
	const s = scene("control", nonce);
	const server = await startDevServer({
		appDir: APP,
		port: await freePort(),
		built: true,
		logFile: s.log,
		env: { ...s.env, MFW_FAKE_BRAIN_NONCE: nonce },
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
		// The session is made on the daemon's next tick, however long that takes; asked before it, chat answers from the records.
		let session: unknown = null;
		for (let i = 0; i < 240 && !session; i++) {
			session = (
				await trpc<{ session: unknown }>(
					server.base,
					"brain.session",
					{ project: "refusal-check" },
					"query",
				)
			).session;
			if (!session) await Bun.sleep(250);
		}
		check(session !== null, "control: the brain has its session");
		check(
			/answered by the scripted fake model/.test(readFileSync(s.log, "utf8")),
			"control: with this boot's nonce the boot log says chat is answered by the fake",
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
			}>(
				server.base,
				"brain.chatThread",
				{ project: "refusal-check" },
				"query",
			);
			answer = t.entries.find((e) => e.kind === "answer");
			if (!answer) await Bun.sleep(250);
		}
		check(
			answer?.source === "brain" && existsSync(s.calls),
			`control: the fake answers (source ${answer?.source}, reason ${answer?.reason})`,
		);
	} finally {
		await server.stop();
	}
} finally {
	rmSync(work, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
