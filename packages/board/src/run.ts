import { errorText, RuleViolationError } from "@mfw/board-core";
import { commands } from "./commands/index.ts";
import {
	lookupTransitionCommand,
	transitionUsage,
} from "./commands/transition.ts";
import {
	CliError,
	type CliIo,
	type Command,
	type ParsedArgs,
	UsageError,
} from "./commands/types.ts";
import { type MfwProject, openMfwProject } from "./project.ts";

/**
 * mfw-board: the board CLI. This file is only the dispatcher (global flags, board
 * discovery, command lookup, usage); every command lives in `commands/`.
 *
 * `runCli` is the whole CLI as a function: argv and an injected environment in,
 * an exit code out, nothing read from or written to the process. `cli.ts` (the
 * bin) is a thin wrapper that hands it the real process; tests hand it a temp
 * dir and a buffer. It keeps no module-level state, so calls never leak into
 * each other.
 */

function usageText(project?: MfwProject): string {
	const lines = [
		"usage: mfw-board [--config <board.yaml>] [--json] <command> ...   (mfw-board <command> --help for one command)",
		"",
	];
	for (const c of commands) for (const u of c.usage) lines.push(`  ${u}`);
	if (project) {
		const t = transitionUsage(project);
		if (t.length > 0) {
			lines.push("", "transition verbs (from this board's config):");
			for (const u of t) lines.push(`  ${u}`);
			lines.push(
				"  (text is required exactly when the verb takes it; --commit commits only",
				"  that document, --push implies --commit)",
			);
		}
	}
	lines.push(
		"",
		"Writes refused by an error rule of the board can be let through with",
		"--override <rule[,rule]> (check always reports every violation).",
		"",
		"The board is found from the cwd upward (board.yaml),",
		"or given with --config <board.yaml> / MFW_BOARD.",
		"",
		"exit codes: 0 ok; 1 command failed (for check: an error-severity issue);",
		"2 usage error; 3 board/config/environment error (no board found, invalid",
		"board.yaml, an unreadable file a check needs).",
	);
	return lines.join("\n");
}

interface Parsed {
	args: ParsedArgs;
	config?: string;
	json: boolean;
}

const VALUE_FLAGS = new Set([
	"--type",
	"--id",
	"--body",
	"--body-file",
	"--dir",
	"--base-rev",
	"--run",
	"--worktree",
	"--lease-ms",
	"--from",
	"--config",
	"--under",
	"--format",
	"--section",
	"--target",
	"--date",
	"--max",
	"--rule",
	"--override",
	"--root",
]);

/** A non-negative integer flag value, or a usage error naming the flag. */
function intFlag(flag: string, v: string): number {
	if (!/^\d+$/.test(v) || !Number.isSafeInteger(Number(v))) {
		throw new UsageError(`${flag} needs a non-negative integer, got '${v}'`);
	}
	return Number(v);
}

function parseArgv(argv: string[]): Parsed {
	const args: ParsedArgs = {
		command: "",
		global: false,
		dryRun: false,
		strict: false,
		list: false,
		boardOnly: false,
		commit: false,
		push: false,
		rest: [],
		fieldArgs: [],
		positional: [],
	};
	let config: string | undefined;
	let json = false;
	let help = false;
	const loose: string[] = [];
	let terminated = false;
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i] as string;
		if (terminated) loose.push(a);
		else if (a === "--") terminated = true;
		else if (VALUE_FLAGS.has(a)) {
			const v = argv[++i];
			if (v === undefined) throw new UsageError(`${a} needs a value`);
			if (a === "--type") args.type = v;
			else if (a === "--id") args.id = v;
			else if (a === "--body") args.body = v;
			else if (a === "--body-file") args.bodyFile = v;
			else if (a === "--dir") args.dir = v;
			else if (a === "--base-rev") args.baseRev = intFlag(a, v);
			else if (a === "--run") args.run = v;
			else if (a === "--worktree") args.worktree = v;
			else if (a === "--lease-ms") args.leaseMs = intFlag(a, v);
			else if (a === "--from") args.from = v;
			else if (a === "--under") args.under = v;
			else if (a === "--format") args.format = v;
			else if (a === "--section") args.section = v;
			else if (a === "--target") args.target = v;
			else if (a === "--date") args.date = v;
			else if (a === "--max") args.max = intFlag(a, v);
			else if (a === "--root") {
				const eq = v.indexOf("=");
				if (eq <= 0 || eq === v.length - 1) {
					throw new UsageError(`--root needs name=path, got '${v}'`);
				}
				args.roots = {
					...(args.roots ?? {}),
					[v.slice(0, eq)]: v.slice(eq + 1),
				};
			} else if (a === "--override")
				args.override = [
					...(args.override ?? []),
					...v.split(",").filter((x) => x.length > 0),
				];
			else if (a === "--rule")
				args.rule = [
					...(args.rule ?? []),
					...v.split(",").filter((x) => x.length > 0),
				];
			else config = v;
		} else if (a === "--json") json = true;
		else if (a === "--help" || a === "-h") help = true;
		else if (a === "--if-present") args.ifPresent = true;
		else if (a === "--global") args.global = true;
		else if (a === "--here") args.here = true;
		else if (a === "--dry-run") args.dryRun = true;
		else if (a === "--strict") args.strict = true;
		else if (a === "--list") args.list = true;
		else if (a === "--board-only") args.boardOnly = true;
		else if (a === "--all") args.all = true;
		else if (a === "--unblocks") args.unblocks = true;
		else if (a === "--commit") args.commit = true;
		else if (a === "--push") args.push = args.commit = true;
		else if (a.startsWith("--"))
			throw new UsageError(
				`unknown flag ${a} (to pass text that starts with --, put it after a bare --)`,
			);
		else loose.push(a);
	}
	const command = loose.shift();
	if (help) args.help = true;
	if (!command) {
		if (help) {
			args.command = "help";
			return { args, config, json };
		}
		throw new UsageError();
	}
	args.command = command;
	args.rest = [...loose];
	for (const a of loose) {
		if (a.includes("=") || a.includes("~")) args.fieldArgs.push(a);
		else args.positional.push(a);
	}
	return { args, config, json };
}

/** `--help`: usage on stdout, exit 0; for one command, just its lines plus
 * (create/update) the board's fields and allowed values. */
async function printHelp(
	name: string,
	cmd: Command | undefined,
	config: string | undefined,
	io: CliIo,
): Promise<void> {
	let project: MfwProject | undefined;
	try {
		project = await openMfwProject(io.cwd, {
			configPath: config,
			env: io.env,
		});
	} catch {
		// no board: static usage only
	}
	// Only its settings are read from here on.
	project?.release();
	if (name === "help" || (!cmd && !project)) {
		io.out(usageText(project));
		return;
	}
	const target = cmd ?? (project && lookupTransitionCommand(project, name));
	if (!target) {
		io.out(usageText(project));
		return;
	}
	io.out(`usage:\n${target.usage.map((u) => `  ${u}`).join("\n")}`);
	if (project && (name === "create" || name === "update")) {
		io.out("\nfields (name=value; name~a|b adds/removes list entries):");
		for (const [t, spec] of Object.entries(project.config.types)) {
			io.out(`  type ${t}:`);
			for (const [f, field] of Object.entries(spec.fields)) {
				const values = (field as { values?: readonly string[] }).values;
				io.out(`    ${f}${values ? `: one of ${values.join(", ")}` : ""}`);
			}
		}
	}
}

/** Runs the CLI once; resolves to the exit code (0 ok, 1 failed, 2 usage, 3 board/config). */
export async function runCli(argv: string[], io: CliIo): Promise<number> {
	let loaded: MfwProject | undefined;
	let configFlag: string | undefined;
	try {
		await dispatch(
			argv,
			io,
			(p) => {
				loaded = p;
			},
			(c) => {
				configFlag = c;
			},
		);
		return 0;
	} catch (e) {
		if (e instanceof UsageError) {
			if (!loaded) {
				try {
					loaded = await openMfwProject(io.cwd, {
						configPath: configFlag,
						env: io.env,
					});
				} catch {
					// no board: usage shows only the static commands
				}
			}
			if (e.message) io.err(`${e.message}\n`);
			io.err(usageText(loaded));
			return 2;
		}
		if (e instanceof CliError) {
			if (e.message) io.err(e.message);
			return e.code;
		}
		if (e instanceof RuleViolationError) {
			const rules = [...new Set(e.violations.map((v) => v.rule))];
			io.err(
				`${e.message}\n(override on purpose with --override ${rules.join(",")})`,
			);
			return 1;
		}
		io.err(errorText(e));
		return 1;
	} finally {
		loaded?.release();
	}
}

async function dispatch(
	argv: string[],
	io: CliIo,
	setLoaded: (p: MfwProject) => void,
	setConfig: (c: string | undefined) => void,
): Promise<void> {
	const { args, config, json } = parseArgv(argv);
	setConfig(config);
	const cmd = commands.find((c) => c.name === args.command);
	if (args.help) return printHelp(args.command, cmd, config, io);
	// Commands that don't need a board work from any directory.
	if (cmd && cmd.needsBoard === false) {
		// biome-ignore lint/suspicious/noExplicitAny: no project for board-less commands
		await cmd.run({ ...io, project: undefined as any, json }, args);
		return;
	}
	let project: MfwProject;
	try {
		project = await openMfwProject(io.cwd, {
			configPath: config,
			env: io.env,
			...(args.override ? { overrideRules: args.override } : {}),
			onOverride: ({ type, id, violation }) =>
				io.err(
					`override: ${violation.rule} on ${type} ${id}: ${violation.message}`,
				),
		});
	} catch (e) {
		// No board, ambiguous board, unreadable or invalid board.yaml.
		throw new CliError(errorText(e), 3);
	}
	setLoaded(project);
	for (const r of args.override ?? []) {
		const known = Object.values(project.config.types)
			.flatMap((t) => t.rules ?? [])
			.find((x) => x.id === r);
		if (known?.severity !== "error") {
			throw new CliError(
				`--override '${r}': not an error-severity rule of this board${known ? " (advisory rules never block a write)" : ""}`,
				2,
			);
		}
	}
	const target = cmd ?? lookupTransitionCommand(project, args.command);
	if (!target) throw new UsageError();
	await target.run({ ...io, project, json }, args);
}
