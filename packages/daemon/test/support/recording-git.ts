import { chmod, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** What one git was started with. */
export interface RecordedGit {
	/** `GIT_ALLOW_PROTOCOL` as it arrived; "unset" lets git use its defaults. */
	protocols: string;
	args: string[];
}

/**
 * A stand-in git that notes what it was started with and then is `git`. For a
 * caller that takes the program to run, so that each call can be looked at.
 */
export async function recordingGit(
	folder: string,
	git = Bun.which("git") as string,
): Promise<{ path: string; calls: () => Promise<RecordedGit[]> }> {
	const path = join(folder, "recording-git");
	const log = join(folder, "recorded");
	await writeFile(log, "");
	// One line a call, fields split by the unit separator: no argument has one.
	await writeFile(
		path,
		`#!/bin/sh\n{ printf '%s' "\${GIT_ALLOW_PROTOCOL-unset}"; for a in "$@"; do printf '\\037%s' "$a" | tr '\\n' ' '; done; echo; } >> "${log}"\nexec "${git}" "$@"\n`,
	);
	await chmod(path, 0o755);
	return {
		path,
		calls: async () =>
			(await readFile(log, "utf8"))
				.split("\n")
				.filter(Boolean)
				.map((line) => {
					const [protocols = "", ...args] = line.split("\u001f");
					return { protocols, args };
				}),
	};
}
