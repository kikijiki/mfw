/**
 * What the tests of a left-over Codex process share: a real bwrap sandbox with
 * a lent dir mounted, a loan whose release left a process behind, and a
 * process that survives being ended.
 */
import { spyOn } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
	acquireCodexLogin,
	lendCodexLogin,
	releaseCodexLogin,
} from "../../src/containment/codex-checkout.ts";

const BWRAP = Bun.which("bwrap");
const SLEEP = Bun.which("sleep");

/** Why a real sandbox cannot be made here, or null: for each suite's `liveGate`. */
export const noSandbox = (): string | null =>
	BWRAP && SLEEP ? null : "no bwrap or sleep";

/** A number no process can have: what a release saw and could not end. */
export const GONE = 2 ** 22 + 7;

/**
 * A real sandbox with `dir` mounted, as a run's has its lent dir. It returns
 * once the program inside runs, so with every mount made: however long the
 * machine takes to start it.
 */
export async function sandboxOn(dir: string) {
	const proc = Bun.spawn(
		[
			BWRAP as string,
			"--unshare-all",
			"--unshare-user",
			"--die-with-parent",
			"--ro-bind",
			"/",
			"/",
			"--tmpfs",
			"/tmp",
			"--bind",
			dir,
			"/tmp/codex",
			"--proc",
			"/proc",
			"--",
			"/bin/sh",
			"-c",
			`echo up && exec ${SLEEP} 60`,
		],
		{ stdout: "pipe", stderr: "pipe" },
	);
	const said = await proc.stdout.getReader().read();
	if (said.done) {
		await proc.exited;
		throw new Error(
			`the sandbox did not start: ${await new Response(proc.stderr).text()}`,
		);
	}
	return proc;
}

/**
 * A lent dir in the shape lending writes, named afresh as lending names it:
 * what has it mounted is found by that name in every process of the machine, so
 * a name shared between tests makes one test end another's sandbox.
 */
export const newRoot = (home: string) => {
	const root = join(home, "agents/codex/checkout", randomUUID(), "root");
	mkdirSync(root, { recursive: true, mode: 0o700 });
	return root;
};

/** A review's loan whose release left a process behind. */
export function releasedLoan(home: string): string {
	const root = newRoot(home);
	const ticket = acquireCodexLogin(home, { what: "reviewer", runId: "01REV" });
	lendCodexLogin(home, ticket, root);
	releaseCodexLogin(home, ticket, () => [GONE]);
	return root;
}

/** Every SIGKILL is swallowed: a process that survives being ended. */
export function unkillable() {
	const real = process.kill.bind(process);
	return spyOn(process, "kill").mockImplementation(((
		pid: number,
		signal?: string | number,
	) => (signal === "SIGKILL" ? true : real(pid, signal as never))) as never);
}
