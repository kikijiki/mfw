/**
 * Run only in the hostile box (hostile-box.ts). The remote runtime's `kill`
 * is given each pid record in turn, beside processes that are not its own.
 * Prints one `CASE` line for each.
 */
import { provenBoxed } from "./hostile-box.ts";

const scratch = provenBoxed();

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { processStartTime } from "../../src/containment/run-liveness.ts";

const RUNTIME = resolve(import.meta.dir, "../../src/runpod-remote-runtime.ts");
const SLEEP = Bun.which("sleep") as string;

/** A process leading its own group, as the runtime itself does. */
const leader = () =>
	Bun.spawn([SLEEP, "60"], {
		detached: true,
		stdout: "ignore",
		stderr: "ignore",
	});

/** What the record holds, given the victim's pid. `null`: no such file. */
const CASES: Record<
	string,
	(pid: number) => { pid: string; start: string | null }
> = {
	itsOwn: (pid) => ({ pid: `${pid}\n`, start: `${processStartTime(pid)}\n` }),
	empty: () => ({ pid: "", start: null }),
	zero: () => ({ pid: "0\n", start: "0\n" }),
	negative: (pid) => ({
		pid: `-${pid}\n`,
		start: `${processStartTime(pid)}\n`,
	}),
	text: () => ({ pid: "abc\n", start: "1\n" }),
	noStart: (pid) => ({ pid: `${pid}\n`, start: null }),
	anotherStart: (pid) => ({ pid: `${pid}\n`, start: "1\n" }),
	// Last: believed, it signals everything there is.
	one: () => ({ pid: "1\n", start: `${processStartTime(1)}\n` }),
};

for (const [name, record] of Object.entries(CASES)) {
	const runDir = join(scratch, name);
	mkdirSync(runDir, { recursive: true });
	const victim = leader();
	const bystander = leader();
	await Bun.sleep(100);
	const held = record(victim.pid);
	writeFileSync(join(runDir, "pid"), held.pid);
	if (held.start !== null) writeFileSync(join(runDir, "pid-start"), held.start);
	const command = Buffer.from(
		JSON.stringify({ type: "kill", reason: "test" }),
	).toString("base64");
	// Its own group: a signal to "my group" must not take this probe with it.
	const runtime = Bun.spawn(
		[process.execPath, "--no-env-file", RUNTIME, "control", runDir, command],
		{ detached: true, stdout: "ignore", stderr: "pipe" },
	);
	const code = await runtime.exited;
	const said = await new Response(runtime.stderr).text();
	await Bun.sleep(200);
	const alive = (p: Bun.Subprocess) =>
		p.exitCode === null && p.signalCode === null;
	console.log(
		`CASE ${JSON.stringify({
			name,
			code,
			victim: alive(victim),
			bystander: alive(bystander),
			exit: existsSync(join(runDir, "exit"))
				? readFileSync(join(runDir, "exit"), "utf8")
				: null,
			refused: said.includes("is not this run's own process"),
		})}`,
	);
	for (const p of [victim, bystander]) p.kill("SIGKILL");
	await Promise.all([victim.exited, bystander.exited]);
}

// What a launch records of itself.
const runDir = join(scratch, "launch");
mkdirSync(runDir, { recursive: true });
const driver = join(scratch, "driver.ts");
writeFileSync(driver, "process.exit(0);\n");
const config = join(scratch, "config.json");
writeFileSync(
	config,
	JSON.stringify({
		runDir,
		executionPath: scratch,
		driverScript: driver,
		secretNames: [],
		driver: {},
		bunPath: process.execPath,
	}),
);
const launched = Bun.spawn(
	[
		process.execPath,
		"--no-env-file",
		"-e",
		`const { processStartTime } = await import(${JSON.stringify(resolve(import.meta.dir, "../../src/containment/run-liveness.ts"))});
require("node:fs").writeFileSync(${JSON.stringify(join(scratch, "own-start"))}, String(processStartTime(process.pid)));
process.argv = [process.argv[0], "x", "run", ${JSON.stringify(config)}];
await import(${JSON.stringify(RUNTIME)});`,
	],
	{ stdout: "ignore", stderr: "inherit" },
);
await launched.exited;
const read = (name: string) =>
	existsSync(join(runDir, name))
		? readFileSync(join(runDir, name), "utf8").trim()
		: null;
console.log(
	`LAUNCH ${JSON.stringify({
		pid: read("pid"),
		launched: String(launched.pid),
		start: read("pid-start"),
		own: readFileSync(join(scratch, "own-start"), "utf8"),
	})}`,
);
console.log("DONE");
process.exit(0);
