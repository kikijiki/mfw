import {
	chmodSync,
	mkdirSync,
	readdirSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

/**
 * The `PATH` of a server a check starts, from nothing but the tools it names.
 *
 * `dir` is built here and comes first: a stub for each agent CLI that refuses
 * to run, and a link to each tool. A link made here is not enough for all of
 * them: mfw takes `sh`, `flock` or `bwrap` only from a folder root owns. So
 * each tool's own package folder follows, the one its file really is in, never
 * the folder it was found in: a profile's bin folder also links whatever else
 * is installed, the real agent CLIs among it.
 */

const AGENT_CLIS = ["claude", "codex", "pi", "opencode"];

const STUB = "#!/bin/sh\necho 'a check never runs an agent CLI' >&2\nexit 97\n";

export function serverPath(
	dir: string,
	tools: readonly string[],
	foundOn: string = process.env.PATH ?? "",
): string {
	mkdirSync(dir, { recursive: true });
	for (const name of AGENT_CLIS) {
		writeFileSync(join(dir, name), STUB);
		chmodSync(join(dir, name), 0o755);
	}
	const packages = new Set<string>();
	for (const tool of tools) {
		const found =
			Bun.which(tool, { PATH: foundOn }) ??
			// Where every system keeps its shell, listed on `PATH` or not.
			(tool === "sh" ? "/bin/sh" : null);
		if (!found) throw new Error(`${tool} is not on PATH`);
		const real = realpathSync(found);
		const holds = readdirSync(dirname(real)).find((name) =>
			AGENT_CLIS.includes(name),
		);
		if (holds)
			throw new Error(
				`${dirname(real)}, where ${tool} is, holds ${holds}: not put on a server's PATH`,
			);
		rmSync(join(dir, tool), { force: true });
		symlinkSync(real, join(dir, tool));
		packages.add(dirname(real));
	}
	return [dir, ...packages].join(":");
}
