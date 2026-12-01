/**
 * Asks git which repository it would take for a command, with that command's
 * environment, and judges the answer (`judgeRepository` in board-core).
 * Asking is `rev-parse`: it reads configuration and runs nothing it names
 * (`repository-from-content.test.ts` holds that for the settings it lists).
 */
import { statSync } from "node:fs";
import {
	type FoundOrRefused,
	judgeRepository,
	NO_TRANSPORT_ENV,
	REPOSITORY_QUESTION,
} from "@mfw/board-core";
import { runProc } from "../proc.ts";
import { requireHostTool } from "../sandbox.ts";
import { HOST_GIT_OVERRIDES } from "./environment.ts";

const isFolder = (path: string): boolean => {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
};

/** The repository git would take for a command run in `cwd` with `env`. */
export async function findRepository(
	cwd: string,
	env: Record<string, string>,
): Promise<FoundOrRefused> {
	// Nothing can be run there at all, and the command itself says so.
	if (!isFolder(cwd)) return { repository: null };
	const gitBin = requireHostTool("git");
	const answer = await runProc(
		[gitBin, ...HOST_GIT_OVERRIDES, ...REPOSITORY_QUESTION],
		{
			cwd,
			env: { ...env, ...NO_TRANSPORT_ENV, GIT_OPTIONAL_LOCKS: "0" },
			// A question that sits on something git cannot read is ended.
			timeoutMs: 10_000,
		},
	);
	return judgeRepository(cwd, answer, {
		git: gitBin,
		named: env.GIT_DIR !== undefined,
	});
}
