/**
 * The usage meter runs `codex app-server` as the owner, outside the lane, with
 * the server's own environment. Pointed into mfw's agent area it would use the
 * agents' login there, so the daemon does not start like that.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { boot } from "../src/boot.ts";
import { serverCodexHomeProblem } from "../src/containment/fleet-paths.ts";
import { silentLogger } from "../src/log.ts";

let base: string;
let mfw: string;
let owner: string;
beforeEach(() => {
	base = realpathSync(mkdtempSync(join(tmpdir(), "mfw-codex-home-")));
	mfw = join(base, "mfw");
	owner = join(base, "owner");
	mkdirSync(join(mfw, "agents/codex/login"), { recursive: true });
	mkdirSync(join(owner, "elsewhere"), { recursive: true });
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const problem = (codexHome: string | undefined, home = owner) =>
	serverCodexHomeProblem(
		mfw,
		codexHome === undefined ? {} : { CODEX_HOME: codexHome },
		home,
	);

describe("the server's own codex home", () => {
	test.each([
		["the agents' login dir", () => join(mfw, "agents/codex/login")],
		["the agent area itself", () => join(mfw, "agents")],
		["a dir that is not made yet", () => join(mfw, "agents/codex/later/on")],
		["a way round with dots", () => `${owner}/../mfw/agents/codex`],
		[
			"a link to it",
			() => {
				symlinkSync(join(mfw, "agents/codex/login"), join(owner, "link"));
				return join(owner, "link");
			},
		],
		[
			"a path below a link to it",
			() => {
				symlinkSync(join(mfw, "agents"), join(owner, "area"));
				return join(owner, "area/codex/login");
			},
		],
		[
			"a link to a folder there that is not made yet",
			() => {
				symlinkSync(join(mfw, "agents/codex/later"), join(owner, "early"));
				return join(owner, "early");
			},
		],
		[
			"a path below such a link",
			() => {
				symlinkSync(join(mfw, "agents/codex/later"), join(owner, "early"));
				return join(owner, "early/home");
			},
		],
		[
			"a relative link, through another, to a folder not made yet",
			() => {
				symlinkSync("../mfw/agents/later", join(owner, "second"));
				symlinkSync("second", join(owner, "first"));
				return join(owner, "first");
			},
		],
	])("is refused when it is %s", (_what, make) => {
		const said = problem(make());
		expect(said).toContain("CODEX_HOME");
		expect(said).toContain(join(mfw, "agents"));
		expect(said).toContain("unset CODEX_HOME");
	});

	test("so is a ~/.codex that links there, with no variable set", () => {
		symlinkSync(join(mfw, "agents/codex/login"), join(owner, ".codex"));
		expect(problem(undefined)).toContain("~/.codex");
		// An empty variable is no choice: codex then uses the default.
		expect(problem("")).toContain("~/.codex");
	});

	test.each([
		["nothing set", () => undefined],
		["the owner's own", () => join(owner, "elsewhere")],
		["mfw's home, above the agent area", () => mfw],
		["a name that only starts alike", () => join(mfw, "agents-other")],
	])("is fine with %s", (_what, make) => {
		expect(problem(make())).toBeNull();
	});

	test("a link that only leads round to itself stops nothing", () => {
		symlinkSync(join(owner, "b"), join(owner, "a"));
		symlinkSync(join(owner, "a"), join(owner, "b"));
		expect(problem(join(owner, "a"))).toBeNull();
	});

	test("the daemon refuses to start with it", async () => {
		const before = process.env.CODEX_HOME;
		process.env.CODEX_HOME = join(mfw, "agents/codex/login");
		try {
			await expect(
				boot({
					projects: [],
					mfwHome: mfw,
					autostart: false,
					log: silentLogger(),
				}),
			).rejects.toThrow(/CODEX_HOME .* is inside mfw's agent area/);
		} finally {
			if (before === undefined) delete process.env.CODEX_HOME;
			else process.env.CODEX_HOME = before;
		}
	});
});
