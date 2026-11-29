/**
 * `mfw agents status|login|refresh|migrate|pin|clear`: the owner's side of the
 * agent config (docs/agent-config.md). Whatever makes, moves or lends the Codex
 * login holds the same lane as an agent run (`codex-checkout.ts`).
 *
 * `login` and `refresh` run the vendor's own CLI on the host, unsandboxed, so
 * they need the owner at a terminal. The CLI gets a short allow-list of the
 * owner's environment: nothing of a surrounding agent session, and no API key
 * that would stand in for the login being made.
 *
 * No host CLI is ever pointed at anything a run can write. `login` signs in
 * into a new directory and moves only the login file in, by name. `refresh`
 * signs in with a login of its own that no run mounts, works on a copy of the
 * template, and changes the template only after the owner has seen the change
 * and agreed.
 */

import {
	chmodSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { fleetLayoutVersion } from "@mfw/plugin-api/harness-registry";
import { readCliVersion } from "../agents/detect.ts";
import { type CodexLoginOutput, parseCodexLoginStatus } from "../codex-lane.ts";
import { sanitizeData } from "../lead/quote-data.ts";
import { runProc } from "../proc.ts";
import { pinnedToolIn } from "../sandbox.ts";
import {
	acquireCodexLogin,
	CODEX_STUCK_NOTE_MS,
	type CodexHolderKind,
	codexKillReport,
	codexKills,
	codexStuck,
	lookAfterCodexLogin,
	readCodexHold,
	readCodexNotice,
	releaseCodexLogin,
} from "./codex-checkout.ts";
import {
	auditLoginDir,
	checkFleetLogin,
	clearFleetSightings,
	clearQuarantine,
	FLEET_CLIS,
	type FleetCli,
	fleetAreaDir,
	fleetLayout,
	fleetLoginDir,
	fleetRefreshDir,
	fleetTemplateDir,
	MAX_LOGIN_BYTES,
	oldLayoutLogin,
	quarantineText,
	readCodexLoginKind,
	readFleetSightings,
	readQuarantine,
	rebuildClaudeJson,
	sweepLoginLeftovers,
	tidyOldLayout,
	writeCodexLoginKind,
} from "./fleet-config.ts";
import {
	type ClaudePinVersion,
	claudePinVersion,
	isAccountId,
	readAccountPin,
	writeAccountPin,
} from "./fleet-pin.ts";
import {
	applyTemplate,
	changeLine,
	diffTemplate,
	runsCode,
	scanDigest,
	scanTemplate,
	shownPath,
	skippedLine,
	templateEntryNames,
} from "./fleet-template.ts";
import { moveLoginFile, readPlainAt, withDir } from "./pinned-fs.ts";

export interface FleetCliDeps {
	home: string;
	env: Record<string, string | undefined>;
	out(line: string): void;
	err(line: string): void;
	isTerminal(): boolean;
	/** Ask the owner; true only for a typed `yes`. */
	confirm(question: string): Promise<boolean>;
	/** The CLI from a PATH directory agents cannot write, or null. */
	findBinary(name: string): string | null;
	/** What its `--version` says, or null. */
	version(binary: string): Promise<string | null>;
	/** Run it with the owner's terminal attached; resolves to its exit code. */
	run(
		argv: string[],
		env: Record<string, string>,
		cwd: string,
	): Promise<number>;
	/** Run it and take its output. */
	capture(
		argv: string[],
		env: Record<string, string>,
		cwd: string,
	): Promise<CodexLoginOutput>;
}

const AGENTS_USAGE = [
	"usage: mfw agents <command> [claude|codex]",
	"",
	"  status [cli]    the agents' login, template and anything blocking them",
	"  login <cli>     sign mfw's agents in (runs the real CLI; you, at a terminal)",
	"  refresh <cli>   let the CLI download skills and plugins, show what would change in the template, apply it if you agree",
	"  migrate [cli]   move a login an earlier mfw kept, so you need not log in again",
	"  pin <cli> [id]  the account a run's login must belong to: claude's organisation id, or codex's ChatGPT workspace id (`none` removes codex's)",
	"  clear <cli>     unblock after you removed what the audit named",
].join("\n");

/** What of the owner's environment a login or refresh gets. */
const OWNER_ENV = [
	"BROWSER",
	"COLORTERM",
	"DBUS_SESSION_BUS_ADDRESS",
	"DISPLAY",
	"HOME",
	"HTTPS_PROXY",
	"HTTP_PROXY",
	"LANG",
	"LOGNAME",
	"NODE_EXTRA_CA_CERTS",
	"NO_PROXY",
	"PATH",
	"SHELL",
	"SSH_CONNECTION",
	"SSL_CERT_FILE",
	"TERM",
	"TZ",
	"USER",
	"WAYLAND_DISPLAY",
	"XDG_RUNTIME_DIR",
	"http_proxy",
	"https_proxy",
	"no_proxy",
] as const;

export function ownerCliEnv(env: FleetCliDeps["env"]): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [name, value] of Object.entries(env)) {
		if (value === undefined) continue;
		if (
			(OWNER_ENV as readonly string[]).includes(name) ||
			name.startsWith("LC_")
		) {
			out[name] = value;
		}
	}
	return out;
}

const LOGIN_NAME: Record<FleetCli, string> = {
	claude: ".credentials.json",
	codex: "auth.json",
};
const MAX_CLAUDE_JSON_BYTES = 8 * 1024 * 1024;

const present = (path: string) => {
	try {
		lstatSync(path);
		return true;
	} catch {
		return false;
	}
};

/** A real directory of the owner's, private. Never one reached through a link. */
const privateDir = (path: string): string => {
	mkdirSync(path, { recursive: true, mode: 0o700 });
	if (!lstatSync(path).isDirectory()) {
		throw new Error(`${path} is not a real directory`);
	}
	chmodSync(path, 0o700);
	return path;
};

const remove = (path: string) => rmSync(path, { recursive: true, force: true });

/** A moved or hand-made login: until a sign-in mfw sees, one Codex at a time. */
const UNKNOWN_KIND =
	"not known to mfw, so one Codex at a time uses it. If it is an API key, sign in again with `mfw agents login codex` and Codex agents run side by side";

const unknownKind = (home: string): boolean => {
	const kind = readCodexLoginKind(home);
	return kind !== "chatgpt" && kind !== "api-key";
};

/** What the claude on PATH is known to do with the pin. Asks only its version. */
async function claudeAge(deps: FleetCliDeps): Promise<ClaudePinVersion> {
	const binary = deps.findBinary("claude");
	return claudePinVersion(binary ? await deps.version(binary) : null);
}

const ageLine = (age: ClaudePinVersion): string =>
	`${age.words}${age.fix ? `. Fix: ${age.fix}` : ""}`;

/** What stops a run from choosing the account of the runs after it. */
function pinLines(home: string, cli: FleetCli): string[] {
	const pin = readAccountPin(home, cli);
	if (cli === "claude") {
		return pin
			? [
					`account pin: organisation ${pin}; claude is told to refuse any other login (read in claude's code, not seen with the real CLI; what it leaves open: docs/agent-config.md, "A swapped login")`,
				]
			: [];
	}
	return pin
		? [
				`account pin: ChatGPT workspace ${pin} (not verified against the real codex)`,
			]
		: [
				"account pin: none. A run can replace the codex login with another account's, and later codex runs would load that account's managed config. Fix: `mfw agents pin codex <workspace id>`, or give codex agents an API key",
			];
}

/** Hold the Codex lane while the owner's command touches the Codex login. */
async function inLane<T>(
	deps: FleetCliDeps,
	cli: FleetCli,
	what: CodexHolderKind,
	use: () => Promise<T>,
): Promise<T> {
	if (cli !== "codex") return use();
	const ticket = acquireCodexLogin(deps.home, { what });
	for (const line of ticket.lines) deps.out(line);
	try {
		return await use();
	} finally {
		releaseCodexLogin(deps.home, ticket);
	}
}

/**
 * One CLI's state, in the lines `status` prints. True when runs can start, and,
 * for a pinned claude login, claude is not known to be too old for the pin.
 */
async function describeFleet(
	deps: FleetCliDeps,
	cli: FleetCli,
): Promise<boolean> {
	const { home, out } = deps;
	const layout = fleetLayout(cli);
	out(
		`${cli} (agent layout ${fleetLayoutVersion(layout)}, drawn from ${layout.observedWith})`,
	);
	/** A look after the login that failed, with nothing below to say so. */
	let unlooked = false;
	if (cli === "codex") {
		const looked = new Date().toISOString();
		const after = lookAfterCodexLogin(home);
		unlooked = after.failed;
		for (const line of after.lines) out(`  ${line}`);
		// What was ended before this look; its own ends are in the lines above.
		for (const kill of codexKills(home)
			.filter((k) => k.last < looked)
			.slice(0, 5)) {
			out(`  ${codexKillReport(kill)}`);
		}
		tidyOldLayout(home, cli);
	}
	for (const line of sweepLoginLeftovers(home, cli)) out(`  ${line}`);
	const login = checkFleetLogin(home, cli);
	let ready = login.state === "ready" && !unlooked;
	if (login.state !== "ready") {
		out(`  login: ${login.state}. ${login.detail}. Fix: ${login.fix}`);
	} else if (login.inUse) {
		const hold = readCodexHold(home);
		out(
			`  login: taken, ${login.inUse}${hold?.runId ? ` (run ${hold.runId})` : ""}, since ${hold?.since ?? "now"}; every other Codex waits`,
		);
	} else {
		out("  login: present (checked by owner, mode and size; never opened)");
	}
	// Nothing else starts while these stay, and only their end changes that. A
	// terminal is told how at once; the desk's note waits a while.
	const stuck =
		cli === "codex" && login.state === "ready"
			? codexStuck(home, Date.now() + CODEX_STUCK_NOTE_MS)
			: null;
	if (stuck) {
		out(`  Fix: ${stuck.fix}`);
		ready = false;
	}
	for (const line of pinLines(home, cli)) out(`  ${line}`);
	if (cli === "codex" && login.state === "ready" && unknownKind(home)) {
		out(`  login kind: ${UNKNOWN_KIND}`);
	}
	if (cli === "claude" && readAccountPin(home, cli)) {
		const age = await claudeAge(deps);
		out(`  ${ageLine(age)}`);
		if (age.state === "too-old") ready = false;
	}
	const notice = cli === "codex" ? readCodexNotice(home) : null;
	if (notice) out(`  note (${notice.at}): ${notice.text}`);
	const old = oldLayoutLogin(home, cli);
	if (old) {
		out(
			login.state === "ready"
				? `  note: an old-layout login is still at ${old}; delete it`
				: `  note: ${old} is from the old layout and is not used. \`mfw agents migrate ${cli}\` moves it`,
		);
	}
	const earlier = readQuarantine(home, cli);
	const now = auditLoginDir(home, cli);
	if (earlier || now.length > 0) {
		ready = false;
		out(
			`  BLOCKED: ${quarantineText(home, cli, now.length ? now : (earlier ?? []))}`,
		);
		out(
			now.length > 0
				? `  Fix: stop every ${cli} agent, remove those entries, check the login, then \`mfw agents clear ${cli}\``
				: `  Fix: the entries are gone; once no ${cli} agent is running, \`mfw agents clear ${cli}\``,
		);
	}
	const template = fleetTemplateDir(home, cli);
	const listed = layout.readOnly.filter((e) => present(join(template, e.path)));
	out(
		`  template ${template}: ${listed.length ? listed.map((e) => e.path).join(", ") : "empty (every run gets empty stand-ins)"}`,
	);
	for (const s of readFleetSightings(home, cli)) {
		out(
			`  unknown path: ${JSON.stringify(s.name)} (layout ${s.layoutVersion}, last ${s.lastSeen}); discarded with its launch. Update mfw if this CLI needs it`,
		);
	}
	out(
		`  download switches, none verified against the real CLI: ${layout.syncOff.map((s) => `${s.name}${s.applied ? "" : " (not applied)"}`).join(", ")}`,
	);
	return ready;
}

/** Run the CLI in a fresh empty directory. */
async function inScratch<T>(use: (cwd: string) => Promise<T>): Promise<T> {
	const cwd = mkdtempSync(join(tmpdir(), "mfw-agents-"));
	try {
		return await use(cwd);
	} finally {
		remove(cwd);
	}
}

const runCli = (
	deps: FleetCliDeps,
	argv: string[],
	extra: Record<string, string>,
) =>
	inScratch((cwd) =>
		deps.run(argv, { ...ownerCliEnv(deps.env), ...extra }, cwd),
	);

const claudeDirs = (config: string, login: string) => ({
	CLAUDE_CONFIG_DIR: config,
	CLAUDE_SECURESTORAGE_CONFIG_DIR: login,
});
const codexDirs = (home: string) => ({
	CODEX_HOME: home,
	CODEX_SQLITE_HOME: home,
});

/** The sentence for a claude that kept its login with its config. */
const ignoredVariable = (misplaced: string) =>
	`mfw: the login was written to ${misplaced}, not to the login dir. This claude version may not support CLAUDE_SECURESTORAGE_CONFIG_DIR; mfw will not use it. Report the version.`;

/**
 * Keep which account the fresh login belongs to: the allow-listed keys of the
 * `.claude.json` this sign-in wrote, over those the template already had.
 */
function keepAccount(template: string, signedIn: string): void {
	const parse = (dir: string): Record<string, unknown> => {
		try {
			const bytes = withDir(dir, (fd) =>
				readPlainAt(fd, ".claude.json", MAX_CLAUDE_JSON_BYTES),
			);
			if (!bytes) return {};
			return JSON.parse(rebuildClaudeJson(bytes.toString("utf8")));
		} catch {
			return {};
		}
	};
	const merged = { ...parse(template), ...parse(signedIn) };
	// Its own name: two sign-ins at once must not write into one file.
	const next = join(template, `.claude.json.next-${process.pid}-${Date.now()}`);
	writeFileSync(next, rebuildClaudeJson(JSON.stringify(merged)), {
		mode: 0o600,
		flag: "wx",
	});
	renameSync(next, join(template, ".claude.json"));
}

/**
 * Pin the organisation of the sign-in just made: the CLI wrote it into the new
 * directory's `.claude.json`, which no run has seen. No token file is read.
 */
function pinSignedInAccount(deps: FleetCliDeps, signedIn: string): void {
	const org = recordedOrganisation(signedIn);
	const before = readAccountPin(deps.home, "claude");
	if (typeof org !== "string" || !isAccountId(org)) {
		writeAccountPin(deps.home, "claude", null);
		deps.err(
			"mfw: claude did not record which organisation this login belongs to, so claude agents stay blocked. Fix: `mfw agents pin claude <organisation id>`",
		);
		return;
	}
	writeAccountPin(deps.home, "claude", org);
	if (before && before !== org.toLowerCase()) {
		deps.out(
			`This login is of another organisation than the last one (${before}). Agents are now pinned to ${org.toLowerCase()}.`,
		);
	}
}

/** The organisation in a directory's `.claude.json`, or undefined. */
function recordedOrganisation(dir: string): unknown {
	try {
		const bytes = withDir(dir, (fd) =>
			readPlainAt(fd, ".claude.json", MAX_CLAUDE_JSON_BYTES),
		);
		return JSON.parse(bytes?.toString("utf8") ?? "{}").oauthAccount
			?.organizationUuid;
	} catch {
		return undefined;
	}
}

/**
 * The owner names the account, or agrees to the one the template holds from the
 * last sign-in (no run writes the template). Shown, and agreed to.
 */
async function pin(
	deps: FleetCliDeps,
	cli: FleetCli,
	named: string | undefined,
): Promise<number> {
	let id = named;
	if (id === undefined) {
		const found =
			cli === "claude"
				? recordedOrganisation(fleetTemplateDir(deps.home, cli))
				: undefined;
		if (typeof found !== "string" || !isAccountId(found)) {
			deps.err(
				`mfw: name the id: \`mfw agents pin ${cli} <${cli === "claude" ? "organisation" : "workspace"} id>\``,
			);
			return 2;
		}
		deps.out(`The last claude sign-in mfw made was of organisation ${found}.`);
		id = found;
	}
	if (id === "none" && cli === "codex") {
		writeAccountPin(deps.home, cli, null);
		for (const line of pinLines(deps.home, cli)) deps.out(line);
		return 0;
	}
	if (!isAccountId(id)) {
		deps.err("mfw: an account id looks like 8-4-4-4-12 hexadecimal digits");
		return 2;
	}
	const warning =
		cli === "claude"
			? "Claude agents will refuse every login that is not of this organisation."
			: "If your codex login is NOT of this workspace, codex signs it out at the next run, and you must log in again.";
	if (!(await deps.confirm(`${warning} Pin ${cli} to ${id.toLowerCase()}?`))) {
		deps.out("Not pinned.");
		return 1;
	}
	writeAccountPin(deps.home, cli, id);
	for (const line of pinLines(deps.home, cli)) deps.out(line);
	if (cli === "claude") deps.out(ageLine(await claudeAge(deps)));
	return 0;
}

/** Directories a sign-in that was killed left behind. Each may hold a login. */
function sweepStaging(area: string): void {
	for (const name of readdirSync(area)) {
		if (name.startsWith("login-staging-")) remove(join(area, name));
	}
}

async function login(
	deps: FleetCliDeps,
	cli: FleetCli,
	binary: string,
): Promise<number> {
	const area = privateDir(join(fleetAreaDir(deps.home), cli));
	const template = privateDir(fleetTemplateDir(deps.home, cli));
	const target = privateDir(fleetLoginDir(deps.home, cli));
	sweepStaging(area);
	const staging = mkdtempSync(join(area, "login-staging-"));
	const name = LOGIN_NAME[cli];
	try {
		if (cli === "claude") {
			const config = privateDir(join(staging, "config"));
			const secure = privateDir(join(staging, "login"));
			deps.out(
				"Claude opens now: type /login, finish in the browser, then /exit.",
			);
			const code = await runCli(deps, [binary], claudeDirs(config, secure));
			if (present(join(config, name))) {
				deps.err(ignoredVariable(join(config, name)));
				return 1;
			}
			if (code !== 0) return code;
			if (!present(join(secure, name))) {
				deps.err(`mfw: claude left no ${name}, so nothing changed`);
				return 1;
			}
			// A rename: the content is never read or copied, and a link a run left
			// at the destination is replaced, never followed. A running agent keeps
			// what it has mounted.
			moveLoginFile(secure, target, name, MAX_LOGIN_BYTES);
			keepAccount(template, config);
			pinSignedInAccount(deps, config);
		} else {
			const env = codexDirs(staging);
			const code = await runCli(deps, [binary, "login"], env);
			if (code !== 0) return code;
			if (!present(join(staging, name))) {
				deps.err(`mfw: codex left no ${name}, so nothing changed`);
				return 1;
			}
			// Asked about the new login, which no run has had a chance to write.
			const status = await inScratch((cwd) =>
				deps.capture(
					[binary, "login", "status"],
					{ ...ownerCliEnv(deps.env), ...env },
					cwd,
				),
			);
			moveLoginFile(staging, target, name, MAX_LOGIN_BYTES);
			writeCodexLoginKind(deps.home, parseCodexLoginStatus(status));
			// A pin for another account would make codex sign this login out.
			if (readAccountPin(deps.home, cli)) {
				writeAccountPin(deps.home, cli, null);
				deps.out(
					"The codex account pin was removed: this is a new login. Pin it again with `mfw agents pin codex <workspace id>`.",
				);
			}
		}
	} finally {
		remove(staging);
	}
	return (await describeFleet(deps, cli)) ? 0 : 1;
}

const refreshArgv = (cli: FleetCli, binary: string): string[] =>
	cli === "claude"
		? [
				binary,
				"-p",
				"say ok",
				"--tools",
				"",
				"--strict-mcp-config",
				"--settings",
				'{"disableAllHooks":true}',
			]
		: [
				binary,
				"exec",
				"--skip-git-repo-check",
				"--sandbox",
				"read-only",
				"-c",
				'approval_policy="never"',
				"-c",
				"features.hooks=false",
				"say ok",
			];

/**
 * Run one tiny prompt with `work` as the CLI's config, signed in with the
 * update's own login. Returns the CLI's exit code, or 1 with a message.
 */
async function downloadInto(
	deps: FleetCliDeps,
	cli: FleetCli,
	binary: string,
	work: string,
	own: string,
): Promise<number> {
	const name = LOGIN_NAME[cli];
	const signInFirst = !present(join(own, name));
	if (signInFirst) {
		deps.out(
			`The template update has a sign-in of its own, which no agent ever sees. Sign ${cli} in for it${cli === "claude" ? ": type /login, finish in the browser, then /exit." : "."}`,
		);
	}
	if (cli === "claude") {
		const env = claudeDirs(work, own);
		if (signInFirst) {
			const code = await runCli(deps, [binary], env);
			if (code !== 0) return code;
		}
		const code = present(join(own, name))
			? await runCli(deps, refreshArgv(cli, binary), env)
			: 1;
		if (present(join(work, name))) {
			deps.err(ignoredVariable(join(work, name)));
			remove(join(work, name));
			return 1;
		}
		if (!present(join(own, name))) {
			deps.err(`mfw: claude left no ${name} for the template update`);
		}
		return code;
	}
	const env = codexDirs(work);
	if (signInFirst) {
		const code = await runCli(deps, [binary, "login"], env);
		if (code !== 0) return code;
		if (!present(join(work, name))) {
			deps.err(`mfw: codex left no ${name} for the template update`);
			return 1;
		}
		moveLoginFile(work, own, name, MAX_LOGIN_BYTES);
	}
	// Codex keeps its login in its config dir: lent for this run, then taken back.
	moveLoginFile(own, work, name, MAX_LOGIN_BYTES);
	try {
		return await runCli(deps, refreshArgv(cli, binary), env);
	} finally {
		if (present(join(work, name))) {
			moveLoginFile(work, own, name, MAX_LOGIN_BYTES);
		}
	}
}

async function refresh(
	deps: FleetCliDeps,
	cli: FleetCli,
	binary: string,
): Promise<number> {
	const template = privateDir(fleetTemplateDir(deps.home, cli));
	const area = privateDir(fleetRefreshDir(deps.home, cli));
	const own = privateDir(join(area, "login"));
	const work = join(area, "work");
	const snapshot = join(area, "pending");
	const trash = join(area, "replaced");
	// A killed update may have left its login lent out.
	const name = LOGIN_NAME[cli];
	if (present(join(work, name)) && !present(join(own, name))) {
		moveLoginFile(work, own, name, MAX_LOGIN_BYTES);
	}
	for (const path of [work, snapshot, trash]) remove(path);
	try {
		privateDir(work);
		privateDir(snapshot);
		const names = templateEntryNames(cli);
		scanTemplate(template, names, work);
		deps.out(
			`Running one tiny prompt with a copy of the template as ${cli}'s config, so it can download its skills and plugins into the copy.`,
		);
		const code = await downloadInto(deps, cli, binary, work, own);
		if (code !== 0) {
			deps.err("mfw: the template is unchanged");
			return code;
		}
		const taken = scanTemplate(work, names, snapshot);
		const current = scanTemplate(template, names);
		const listed = scanTemplate(snapshot, names);
		const changes = diffTemplate(current, listed);
		for (const skipped of taken.skipped) {
			deps.out(`  left out ${skippedLine(skipped)}`);
		}
		if (changes.length === 0) {
			deps.out(`${cli}: the template needs no change.`);
			clearFleetSightings(deps.home, cli);
			return (await describeFleet(deps, cli)) ? 0 : 1;
		}
		deps.out(
			`${changes.length} change(s) to ${template}. Every later ${cli} agent is instructed by it and can run what is in it:`,
		);
		for (const change of changes) deps.out(changeLine(change));
		// An entry is replaced whole, so a link in it goes too, though the
		// update never reads through it.
		const replaced = new Set(changes.map((c) => c.path.split("/")[0]));
		for (const lost of current.skipped) {
			if (!replaced.has(lost.path.split("/")[0])) continue;
			deps.out(
				`  removed ${skippedLine(lost)} (yours: ${shownPath(lost.path.split("/")[0] as string)} is replaced as a whole)`,
			);
		}
		const code_ = changes.filter(
			(c) => c.kind !== "removed" && runsCode(c),
		).length;
		deps.out(
			code_ > 0
				? `${code_} added or changed file(s) can run code; each is marked [CAN RUN CODE].`
				: "No added or changed file is marked as able to run code.",
		);
		if (!(await deps.confirm("Apply these changes to the template?"))) {
			deps.out("Not applied. The template is unchanged.");
			return 1;
		}
		// What is applied is what was shown. The copy moves to a new name first,
		// which nothing left running from the download knows.
		const agreed = join(area, `agreed-${process.pid}-${Date.now()}`);
		renameSync(snapshot, agreed);
		try {
			if (
				scanDigest(current) !== scanDigest(scanTemplate(template, names)) ||
				scanDigest(listed) !== scanDigest(scanTemplate(agreed, names))
			) {
				deps.err(
					"mfw: the template or the update changed while you were reading, so nothing was applied; run again",
				);
				return 1;
			}
			applyTemplate(agreed, template, trash, changes);
		} finally {
			remove(agreed);
		}
		deps.out("Applied.");
		clearFleetSightings(deps.home, cli);
		return (await describeFleet(deps, cli)) ? 0 : 1;
	} finally {
		if (!present(join(work, name))) remove(work);
		remove(snapshot);
	}
}

/**
 * Move one old-layout login by name, with the owner's agreement. True when
 * there is nothing left to do for this CLI.
 */
async function migrate(deps: FleetCliDeps, cli: FleetCli): Promise<boolean> {
	const source = oldLayoutLogin(deps.home, cli);
	if (!source) {
		deps.out(`${cli}: no old-layout login to move.`);
		return true;
	}
	const name = LOGIN_NAME[cli];
	const area = join(fleetAreaDir(deps.home), cli);
	const target = join(fleetLoginDir(deps.home, cli), name);
	if (present(target)) {
		deps.err(
			`mfw: ${target} already exists, so nothing was moved. Delete ${source} if you do not need it.`,
		);
		return false;
	}
	const st = lstatSync(source);
	if (!st.isFile() || !lstatSync(area).isDirectory()) {
		deps.err(
			`mfw: ${source} is not a plain file in a real directory (a link is never followed), so it was not moved. Log in again: \`mfw agents login ${cli}\``,
		);
		return false;
	}
	if (
		!(await deps.confirm(
			`Move the ${cli} login ${source} to ${target}? It is moved by name and not read.`,
		))
	) {
		deps.out(`${cli}: not moved.`);
		return false;
	}
	privateDir(fleetTemplateDir(deps.home, cli));
	privateDir(fleetLoginDir(deps.home, cli));
	try {
		moveLoginFile(area, fleetLoginDir(deps.home, cli), name, MAX_LOGIN_BYTES);
	} catch (err) {
		deps.err(`mfw: not moved: ${sanitizeData((err as Error).message, 600)}`);
		return false;
	}
	deps.out(`${cli}: login moved to ${target}, mode 600.`);
	if (cli === "codex") deps.out(`codex: its kind is ${UNKNOWN_KIND}.`);
	if (cli === "claude" && !readAccountPin(deps.home, cli)) {
		deps.out(
			"claude: mfw does not know this login's organisation. Run `mfw agents login claude`, or `mfw agents pin claude <organisation id>`; agents wait until then.",
		);
	}
	return true;
}

/** `inLane` for a step that reports a refusal and says it is not done. */
async function laneCommand(
	deps: FleetCliDeps,
	cli: FleetCli,
	what: CodexHolderKind,
	step: (deps: FleetCliDeps, cli: FleetCli) => Promise<boolean>,
): Promise<boolean> {
	try {
		return await inLane(deps, cli, what, () => step(deps, cli));
	} catch (err) {
		deps.err(`mfw: ${sanitizeData((err as Error).message, 600)}`);
		return false;
	}
}

export async function runAgentsCommand(
	args: readonly string[],
	deps: FleetCliDeps,
): Promise<number> {
	const [command, name, ...rest] = args;
	if (command === undefined || command === "--help" || command === "-h") {
		deps.out(AGENTS_USAGE);
		return command === undefined ? 2 : 0;
	}
	const cli = FLEET_CLIS.find((c) => c === name);
	const usage = () => {
		deps.err(AGENTS_USAGE);
		return 2;
	};
	if (
		rest.length > (command === "pin" ? 1 : 0) ||
		(name !== undefined && !cli)
	) {
		return usage();
	}
	if (command === "status") {
		let ready = true;
		for (const c of cli ? [cli] : FLEET_CLIS) {
			ready = (await describeFleet(deps, c)) && ready;
		}
		return ready ? 0 : 1;
	}
	if (command === "migrate") {
		if (!deps.isTerminal()) {
			deps.err("mfw: `agents migrate` asks you first. Run it in a terminal.");
			return 2;
		}
		let done = true;
		for (const c of cli ? [cli] : FLEET_CLIS) {
			done = (await laneCommand(deps, c, "migrate", migrate)) && done;
		}
		return done ? 0 : 1;
	}
	if (!cli) return usage();
	if (command === "pin") {
		const [id] = rest;
		if (!deps.isTerminal()) {
			deps.err("mfw: `agents pin` asks you first. Run it in a terminal.");
			return 2;
		}
		return pin(deps, cli, id);
	}
	if (command === "clear") {
		const remaining = clearQuarantine(deps.home, cli);
		if (remaining.length > 0) {
			deps.err(`mfw: ${quarantineText(deps.home, cli, remaining)}`);
			return 1;
		}
		deps.out(`${cli}: unblocked.`);
		return 0;
	}
	if (command !== "login" && command !== "refresh") return usage();
	if (!deps.isTerminal()) {
		deps.err(
			`mfw: \`agents ${command}\` runs ${cli} itself, outside any sandbox. Run it yourself in a terminal.`,
		);
		return 2;
	}
	// A login that only needs moving is offered first.
	if (
		command === "login" &&
		oldLayoutLogin(deps.home, cli) &&
		!present(join(fleetLoginDir(deps.home, cli), LOGIN_NAME[cli]))
	) {
		if (await laneCommand(deps, cli, "migrate", migrate)) {
			return (await describeFleet(deps, cli)) ? 0 : 1;
		}
	}
	const binary = deps.findBinary(cli);
	if (!binary) {
		deps.err(
			`mfw: no \`${cli}\` on PATH in a directory agents cannot write. Fix: install it`,
		);
		return 1;
	}
	// A login this claude might not hold to its account is not made at all.
	if (command === "login" && cli === "claude") {
		const age = await claudeAge(deps);
		if (age.state === "too-old") {
			deps.err(`mfw: not signing in. ${ageLine(age)}`);
			return 1;
		}
		// Said before claude runs, not after a sign-in it might have changed.
		if (age.state === "unknown") deps.err(`mfw: ${ageLine(age)}`);
	}
	try {
		return await inLane(deps, cli, command, () =>
			(command === "login" ? login : refresh)(deps, cli, binary),
		);
	} catch (err) {
		deps.err(`mfw: ${sanitizeData((err as Error).message, 600)}`);
		return 1;
	}
}

const INTERRUPTS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

export function liveFleetCliDeps(home: string): FleetCliDeps {
	return {
		home,
		env: process.env,
		out: (l) => console.log(l),
		err: (l) => console.error(l),
		isTerminal: () => process.stdin.isTTY === true,
		confirm: async (question) => {
			const reader = createInterface({
				input: process.stdin,
				output: process.stdout,
			});
			// The reader takes Ctrl-C for itself. It must stop mfw, not count as
			// a "no" after which the command carries on.
			reader.on("SIGINT", () => {
				reader.close();
				process.kill(process.pid, "SIGINT");
			});
			try {
				return (
					(await reader.question(`${question} Type yes: `)).trim() === "yes"
				);
			} catch {
				return false;
			} finally {
				reader.close();
			}
		},
		findBinary: (name) => pinnedToolIn(name, process.env.PATH),
		version: (binary) => readCliVersion(binary),
		run: async (argv, env, cwd) => {
			const child = Bun.spawn(argv, {
				cwd,
				env,
				stdio: ["inherit", "inherit", "inherit"],
			});
			// Ctrl-C must not kill mfw before it has removed what the CLI wrote:
			// pass it on, wait for the CLI, then report an interrupted run.
			let interrupted = false;
			const forward = (signal: NodeJS.Signals) => {
				interrupted = true;
				child.kill(signal);
			};
			for (const s of INTERRUPTS) process.on(s, forward);
			try {
				const code = await child.exited;
				return interrupted ? 130 : code;
			} finally {
				for (const s of INTERRUPTS) process.off(s, forward);
			}
		},
		capture: (argv, env, cwd) =>
			runProc(argv, { cwd, env, timeoutMs: 15_000, maxOutputBytes: 16_384 }),
	};
}
