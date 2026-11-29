/**
 * A box for tests that hand mfw a damaged record. A record that is believed can
 * make mfw signal any process it may signal and delete any folder it may write,
 * so whatever the code under test does, it must be able to reach only this box.
 *
 * The box has its own pid namespace, so an outer process cannot be named. Its
 * file system is built from nothing: the system's programs and this repo
 * read-only, one writable scratch folder, and its own `/tmp`, `/proc` and
 * `/dev`. No home directory is in it.
 *
 * A script run here calls {@link provenBoxed} before anything of mfw's; it
 * throws unless both limits hold.
 */
import {
	existsSync,
	readdirSync,
	readFileSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

const REPO = resolve(import.meta.dir, "../../../..");
const BOXED = "MFW_TEST_HOSTILE_BOX";

/** Why the box cannot be built here, or null. */
export const noHostileBox = (): string | null =>
	Bun.which("bwrap") && Bun.which("sleep") ? null : "no bwrap or sleep";

/**
 * Run `script`, a module of this repo or under `scratch`, in the box.
 * `scratch` is the only folder it can write. Gives what it printed; a script
 * still running after `limitMs` is ended with its box.
 */
export async function runInHostileBox(
	scratch: string,
	script: string,
	limitMs = 90_000,
): Promise<{ code: number; stdout: string; stderr: string }> {
	const programs = [
		process.execPath,
		Bun.which("bwrap") as string,
		Bun.which("sleep") as string,
	];
	const system = ["/nix", "/usr", "/bin", "/sbin", "/lib", "/lib64", "/etc"];
	const outside = programs
		.flatMap((p) => [dirname(p), dirname(realpathSync(p))])
		.filter((d) => !system.some((s) => d === s || d.startsWith(`${s}/`)))
		// `/run/current-system/sw/bin` and the like are links into the store.
		.filter((d) => !d.startsWith("/run/"));
	const proc = Bun.spawn(
		[
			Bun.which("bwrap") as string,
			"--die-with-parent",
			"--unshare-all",
			"--unshare-user",
			"--clearenv",
			...[...system, ...outside].flatMap((d) => ["--ro-bind-try", d, d]),
			"--ro-bind",
			REPO,
			REPO,
			"--proc",
			"/proc",
			"--dev",
			"/dev",
			"--tmpfs",
			"/tmp",
			// After the repo, which it may lie in.
			"--bind",
			scratch,
			scratch,
			"--setenv",
			BOXED,
			scratch,
			"--setenv",
			"MFW_TEST_OUTER_HOME",
			homedir(),
			"--setenv",
			"HOME",
			join(scratch, "home"),
			"--setenv",
			"PATH",
			programs.map((p) => dirname(realpathSync(p))).join(":"),
			"--chdir",
			scratch,
			"--",
			process.execPath,
			"--no-env-file",
			script,
		],
		{ stdout: "pipe", stderr: "pipe" },
	);
	const limit = setTimeout(() => proc.kill("SIGKILL"), limitMs);
	const [stdout, stderr, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	clearTimeout(limit);
	return { code, stdout, stderr };
}

const processes = () =>
	readdirSync("/proc").filter((name) => /^[0-9]+$/.test(name));

/**
 * Throws unless this process is inside the box: a fresh pid namespace, and no
 * writable file system but the box's own. Reads, and writes nothing but a
 * canary in the scratch folder.
 */
export function provenBoxed(): string {
	const scratch = process.env[BOXED];
	const refuse = (why: string): never => {
		throw new Error(`refusing to go on, not boxed: ${why}`);
	};
	if (!scratch) return refuse("not started by runInHostileBox");
	if (process.pid > 30 || processes().length > 6) {
		refuse(`not a fresh pid namespace: pid ${process.pid} of ${processes()}`);
	}
	const home = process.env.MFW_TEST_OUTER_HOME as string;
	for (const name of [".claude", ".config", ".ssh", ".local"]) {
		if (existsSync(join(home, name))) refuse(`${name} of the outer home`);
	}
	const own = (at: string) =>
		at === "/" ||
		[scratch, "/proc", "/dev", "/tmp", "/newroot"].some(
			(dir) => at === dir || at.startsWith(`${dir}/`),
		);
	for (const line of readFileSync("/proc/self/mountinfo", "utf8").split("\n")) {
		const fields = line.split(" ");
		const at = fields[4];
		if (at && fields[5]?.split(",").includes("rw") && !own(at)) {
			refuse(`${at} is writable`);
		}
	}
	try {
		writeFileSync(join(REPO, ".hostile-box-canary"), "x");
		refuse("the repo can be written");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "EROFS") throw err;
	}
	writeFileSync(join(scratch, "inside-canary"), "x");
	return scratch;
}
