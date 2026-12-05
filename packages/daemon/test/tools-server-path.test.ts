import { afterEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { serverPath } from "../../../tools/screenshots/serverPath.ts";

const AGENT_CLIS = ["claude", "codex", "pi", "opencode"];

let base = "";
afterEach(() => {
	if (base) rmSync(base, { recursive: true, force: true });
	base = "";
});

function program(at: string): string {
	mkdirSync(dirname(at), { recursive: true });
	writeFileSync(at, "#!/bin/sh\nexit 0\n");
	chmodSync(at, 0o755);
	return at;
}

/** Two packages of one tool each, and a profile folder linking them beside an agent CLI. */
function machine() {
	base = realpathSync(mkdtempSync(join(tmpdir(), "mfw-test-server-path-")));
	const flock = program(join(base, "util-linux/bin/flock"));
	const bash = program(join(base, "bash/bin/bash"));
	symlinkSync("bash", join(base, "bash/bin/sh"));
	const claude = program(join(base, "agent/bin/claude"));
	const profile = join(base, "profile/bin");
	mkdirSync(profile, { recursive: true });
	symlinkSync(flock, join(profile, "flock"));
	symlinkSync(join(base, "bash/bin/sh"), join(profile, "sh"));
	symlinkSync(claude, join(profile, "claude"));
	return { profile, flock, bash };
}

describe("the PATH of a server a check starts", () => {
	test("holds the folder the check builds and each tool's own package, never the profile it was found in", () => {
		const m = machine();
		const own = join(base, "own");
		const path = serverPath(own, ["flock", "sh"], m.profile);
		expect(path.split(":")).toEqual([own, dirname(m.flock), dirname(m.bash)]);
		expect(realpathSync(Bun.which("flock", { PATH: path }) as string)).toBe(
			m.flock,
		);
		expect(realpathSync(Bun.which("sh", { PATH: path }) as string)).toBe(
			m.bash,
		);
	});

	test("every agent CLI is a stub that refuses", () => {
		const m = machine();
		const own = join(base, "own");
		const path = serverPath(own, ["sh"], m.profile);
		for (const name of AGENT_CLIS) {
			expect(Bun.which(name, { PATH: path })).toBe(join(own, name));
			expect(Bun.spawnSync([join(own, name), "--version"]).exitCode).toBe(97);
		}
	});

	test("a package folder that holds an agent CLI is refused", () => {
		const m = machine();
		program(join(dirname(m.flock), "codex"));
		expect(() => serverPath(join(base, "own"), ["flock"], m.profile)).toThrow(
			/holds codex/,
		);
	});

	test("a tool that is nowhere is said, and sh is taken from /bin", () => {
		const m = machine();
		expect(() => serverPath(join(base, "own"), ["tmux"], m.profile)).toThrow(
			/tmux is not on PATH/,
		);
		const bare = join(base, "empty");
		mkdirSync(bare);
		const path = serverPath(join(base, "own2"), ["sh"], bare);
		expect(path.split(":")[1]).toBe(dirname(realpathSync("/bin/sh")));
	});
});
