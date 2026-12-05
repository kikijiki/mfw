/**
 * Asks git which repository it would take for a command, with that command's
 * environment, and judges the answer (`judgeRepository` in board-core).
 * Asking is `rev-parse`: it reads configuration and runs nothing it names
 * (`repository-from-content.test.ts` holds that for the settings it lists).
 */
import {
	type FoundOrRefused,
	judgeRepository,
	NO_TRANSPORT_ENV,
	REPOSITORY_QUESTION,
	targetAt,
	unlooked,
} from "@mfw/board-core";
import { runProc } from "../proc.ts";
import { requireHostTool } from "../sandbox.ts";
import { HOST_GIT_OVERRIDES } from "./environment.ts";

/** The repository git would take for a command run in `cwd` with `env`. */
export async function findRepository(
	cwd: string,
	env: Record<string, string>,
): Promise<FoundOrRefused> {
	// Where it is proven that there is no folder, nothing can be run there at
	// all, and the command itself says so.
	try {
		if (!targetAt(cwd)?.isDirectory()) return { repository: null };
	} catch (e) {
		return { refusal: unlooked(cwd, e, "git-lookup") };
	}
	const gitBin = requireHostTool("git");
	const answer = await runProc(
		[gitBin, ...HOST_GIT_OVERRIDES, ...REPOSITORY_QUESTION],
		{
			cwd,
			env: { ...env, ...NO_TRANSPORT_ENV, GIT_OPTIONAL_LOCKS: "0" },
			// A question that sits on something git cannot read is ended.
			timeoutMs: 10_000,
			// The paths in the answer are judged as the bytes git wrote.
			rawStdout: true,
		},
	);
	return judgeRepository(
		cwd,
		{ ...answer, stdout: answer.stdoutBytes ?? new Uint8Array() },
		{
			git: gitBin,
			named: env.GIT_DIR !== undefined,
		},
	);
}
