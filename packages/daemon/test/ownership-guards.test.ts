/**
 * A copy must never be able to act on anything outside itself (`ownership.ts`).
 * This scan lists, file by file, what the server's source does of the kinds
 * below: signals, deletes and moves, writes and copies, tmux sessions by name,
 * ssh command lines, pushes, a run's stored folders read past the registry, and
 * the ownership checks themselves. A new call, a call aimed at something else,
 * or a check that is gone fails here until somebody has said WHOSE thing it
 * acts on and why that is this repository's to act on.
 *
 * Writes, deletes and moves made through the path guard (`ConfinedDir`, in
 * board-core's confined.ts) are counted too, by the guard's own method names:
 * `writeAtomic`, `appendWithin`, `removeWithin`, `removeEmptyDir`,
 * `renameWithin`, and `openFile` with a flag that can write; so are the calls
 * of `removeStateFile`, the one helper that deletes for several callers. The
 * guard keeps a call inside the folder it was given; whose that folder is
 * stays a question for this list.
 *
 * WHAT IT DOES NOT SEE, so that nothing leans on it for these:
 * - it reads text, not types or values: a call under another name (`const del =
 *   rm`), through any other object (`transport.exec(...)`), or inside a shell or
 *   remote script is not seen, nor is a target that keeps its spelling while
 *   what the variable holds changes;
 * - reading a file (`readFile(row.path)`), `mkdir`, `chmod`, writes through an
 *   open handle, an `openFile` whose flags are held in a variable, and git
 *   commands other than a push;
 * - code outside the roots in `source-scan.ts` (the web app, the CLI, tools);
 * - whether a reason below is true: a person checks that when the line changes.
 * Which paths are kept inside the project, and which are not yet, is in
 * docs/threat-model.md and `path-containment-scan.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	callsIn,
	codeOf,
	type Scan,
	scanned,
	sourceFiles,
} from "./support/source-scan.ts";

/** Namespaces a file may import `node:fs` as. */
const NS = "(?:(?<![\\w.])|\\b(?:fs|fsp|fsPromises|nodeFs|promises)\\.)";

const call = (names: string, more = "") =>
	new RegExp(`${NS}(?:${names})\\(${more}`, "g");

const SCANS = {
	signals: {
		pattern:
			/\.kill\(|pidfd_send_signal\(|"kill-(?:session|server|window|pane)"/g,
	},
	deletes: {
		pattern: call(
			"rm|rmSync|unlink|unlinkSync|rmdir|rmdirSync|rename|renameSync|removeTree",
			"|\\.(?:delete|unlink)\\(\\)|\\.(?:removeWithin|removeEmptyDir|renameWithin|removeStateFile)\\(",
		),
		targets: (found) => (found.includes("rename") ? 2 : 1),
	},
	writes: {
		pattern: call(
			"writeFile|writeFileSync|appendFile|appendFileSync|writeFileAtomic|createWriteStream|cp|cpSync|copyFile|copyFileSync|symlink|symlinkSync|link|linkSync|truncate|truncateSync",
			"|\\bBun\\.write\\(|\\.(?:writeAtomic|appendWithin)\\(|\\.openFile\\((?=[^;]*?\\bO_(?:WRONLY|RDWR|APPEND|CREAT|TRUNC)\\b)",
		),
		targets: (found) => (/cp|copyFile|link/.test(found) ? 2 : 1),
	},
	tmux: {
		pattern:
			/"(?:has-session|send-keys|list-sessions|new-session|capture-pane|respawn-pane|attach-session)"/g,
	},
	ssh: {
		pattern: /\[\s*"(?:ssh|scp|rsync)"\s*,|which\(\s*"(?:ssh|scp|rsync)"/g,
	},
	pushes: { pattern: /\bhardenedPush\(|"push"/g },
	runfolders: {
		pattern:
			/\bruns\.(?:workspacePath|targetExecutionPath|cwd)\b|\b(?:workspace_path|target_execution_path)\b/g,
	},
	guards: {
		pattern:
			/\b(?:assertPlainStateDir|assertBoardStaysInside|assertSafeName|isOwnRunPath|ownRunPath|outOfReach|waitsForOwner|heldForOwner|recordedElsewhere|claimedByAnother|heldElsewhere|sessionElsewhere|processOwner|isProvenNewcomer|isSameFolder|leaseCostFor)(?:\?\.)?\(/g,
	},
} satisfies Record<string, Scan>;

/** By file: how many calls, a digest of what they are aimed at, and why that is allowed. */
type Reviewed = Record<string, readonly [number, string, string]>;

const OWN_TEMP = "only a temporary file or folder the same code made";
const HOST_FILES = "the host's own files, named from nothing a project records";
const OWN_CHILD = "only a child process this code started";
const BOARD_FILES =
	"files of this project's board, at paths its board.yaml names, through the board's guard, which refuses a path or a link that leads out of the board";
const MARKER_WRITER =
	"the host's marker beside a run clone: `CloneWorkspace` writes the one in its own folder; otherwise only one already beside the run folder a caller is about to use is rewritten, changing what it says of work not in the project and nothing else. WHOSE the clone is is NOT checked here: callers pass a run's folder as the registry admits it";
const STATE_FILES =
	"mfw's own files under .mfw: links are refused when the project is attached (ownership.ts) and again here, by the state guard";
const THE_GUARD =
	"the guard itself: it acts on a name in a folder it reached under its root and holds open, never through a link out of it; whose root that is, is for each caller listed here";
const LOCK_FILE =
	"the lock file its caller names, opened through the guard to take the holder's note";

const REVIEWED: Record<keyof typeof SCANS, Reviewed> = {
	signals: {
		"board-core/kernel-lock.ts": [3, "3683fffa", OWN_CHILD],
		"daemon/agent-host.ts": [
			2,
			"356b6d95",
			"a session this code just started, or one `ownsSession` showed was started in this run folder",
		],
		"daemon/agents/bridge-lifecycle.ts": [2, "5573e617", OWN_CHILD],
		"daemon/agents/bridges/acp-bridge.ts": [2, "5573e617", OWN_CHILD],
		"daemon/agents/bridges/claude-app-server.ts": [1, "0237bbea", OWN_CHILD],
		"daemon/agents/bridges/codex-exec-bridge.ts": [1, "0237bbea", OWN_CHILD],
		"daemon/agents/drivers/app-server-driver.ts": [2, "5573e617", OWN_CHILD],
		"daemon/containment/agent-launch-run.ts": [2, "605ef165", OWN_CHILD],
		"daemon/containment/check-sandbox.ts": [1, "c1ffc349", OWN_CHILD],
		"daemon/containment/codex-checkout.ts": [
			1,
			"0bdef10e",
			"only a process that mounts the login folder this mfw home lent, checked again right before the signal, once its holder gave the login up or died: which folder comes from the host record under the home, never from a project",
		],
		"daemon/containment/dev-env-build.ts": [2, "cce7a939", OWN_CHILD],
		"daemon/containment/dev-env-cache.ts": [1, "c1ffc349", OWN_CHILD],
		"daemon/containment/dev-env-sources.ts": [2, "cce7a939", OWN_CHILD],
		"daemon/containment/egress-relay.ts": [1, "ad396ef3", OWN_CHILD],
		"daemon/containment/egress-run.ts": [
			1,
			"c0b770c9",
			"a proxy this host recorded in its own index, with its start time",
		],
		"daemon/containment/fleet-cli.ts": [
			2,
			"ef368461",
			"the agents command itself, to pass on the owner's Ctrl-C, and the CLI it spawned",
		],
		"daemon/containment/oneshot-agent.ts": [2, "cce7a939", OWN_CHILD],
		"daemon/containment/probe-collect-core.ts": [4, "4823956a", OWN_CHILD],
		"daemon/deployment-smoke.ts": [2, "1821c4b5", OWN_CHILD],
		"daemon/host-probe-runtime.ts": [1, "c1ffc349", OWN_CHILD],
		"daemon/kernel-lock.ts": [3, "3683fffa", OWN_CHILD],
		"daemon/leftover-processes.ts": [
			3,
			"8deb9f1e",
			"only a process carrying this run folder's token, or an unmarked one the host's records give this folder",
		],
		"daemon/local-execution-target.ts": [
			2,
			"ac05469f",
			"asks AgentHost, which signals only this folder's session",
		],
		"daemon/proc.ts": [
			3,
			"d9df7221",
			"the process group of a command this call spawned",
		],
		"daemon/repo-view.ts": [1, "b4b6c6a0", OWN_CHILD],
		"daemon/run-change.ts": [2, "6cbcf819", OWN_CHILD],
		"daemon/run-workspace/clone-owner.ts": [
			1,
			"b16d434c",
			"signal 0: asks, sends nothing",
		],
		"daemon/run-workspace/verifier-clone.ts": [
			1,
			"b9b50eff",
			"signal 0: asks, sends nothing",
		],
		"daemon/run-workspace/wip-helper.ts": [1, "c1ffc349", OWN_CHILD],
		"daemon/run-workspace/wip-snapshot.ts": [1, "c1ffc349", OWN_CHILD],
		"daemon/runpod-remote-runtime.ts": [
			2,
			"656611ff",
			"runs inside the Pod, on the process group it started there",
		],
		"daemon/supervisor.ts": [
			7,
			"02890b65",
			"its own method, for a run `waitsForOwner` did not hold, and AgentHost, which signals only this folder's session",
		],
		"daemon/usage/codex-usage.ts": [
			3,
			"d278d53e",
			"the child this call spawned, and the process group it leads (spawned detached)",
		],
	},
	deletes: {
		"board-core/confined.ts": [11, "d4c8da18", THE_GUARD],
		"board-core/fsatomic.ts": [
			2,
			"acb19e41",
			"the temporary file of the write it was asked for",
		],
		"board-core/store.ts": [1, "e2a4716a", BOARD_FILES],
		"core/fsatomic.ts": [
			2,
			"acb19e41",
			"the temporary file of the write it was asked for",
		],
		"daemon/agent-host.ts": [
			11,
			"ffb540ad",
			"its own secret handoff and clone; host records under a run id only with this folder's launch script or record; files in the run's own folder",
		],
		"daemon/agent-review.ts": [1, "698c749a", OWN_TEMP],
		"daemon/agents/bridges/acp-bridge.ts": [1, "0db775f5", OWN_TEMP],
		"daemon/auth/cli.ts": [2, "23ea970b", HOST_FILES],
		"daemon/auth/service.ts": [2, "bcdf1f35", HOST_FILES],
		"daemon/brain-runtime/brain-socket.ts": [
			5,
			"961fa0a5",
			"this server's own turn folders",
		],
		"daemon/containment/agent-launch.ts": [1, "59d8bd27", OWN_TEMP],
		"daemon/containment/agent-preflight.ts": [1, "792cebf6", OWN_TEMP],
		"daemon/containment/brain-launch.ts": [
			2,
			"1ee01914",
			"files in the control folder of the run being launched",
		],
		"daemon/containment/brain-transcript.ts": [
			5,
			"0cfd1d64",
			"the store of one binding (`projectRef`), never found by session id alone",
		],
		"daemon/containment/codex-checkout.ts": [
			5,
			"3d8b1969",
			"the codex login lane's, named by the host alone, never by a project. Four removals by fixed name in the folder of the host's records (`agents-state/fleet`; a link the owner already had at it or at `agents-state` is followed, even to outside the home): the notice, the list of who waits and an unused claim's record, each only after seeing that no link has come to stand on the way to that folder since the call began, and a loan's record, only after seeing the same of the way to the file itself. A claim filed by a desk is removed for a run id only on that desk's word or the word of the process about to launch the run: a run id alone, which a copied database carries too, is not enough for another desk. One move, of a bad entry out of the lent folder into `agents/codex/set-aside`, both under the mfw home through no link: the lent folder is checked (and only in the shape lending writes) before its entry is reopened, and where it goes is checked again in the move. (The deletion of a lent folder, which this scan does not count, is checked the same way right before it)",
		],
		"daemon/containment/dev-env-build.ts": [1, "0eb9f647", OWN_TEMP],
		"daemon/containment/dev-env-cache.ts": [
			8,
			"27342613",
			"the host's cache, keyed by the repository's real path",
		],
		"daemon/containment/dev-env-deps.ts": [
			5,
			"e6ee8024",
			"the host's dependency cache",
		],
		"daemon/containment/egress-proxy.ts": [
			2,
			"39e9af73",
			"the socket this proxy was given",
		],
		"daemon/containment/egress-run.ts": [
			6,
			"7c0a9069",
			"proxy files of a run being launched (refused while another folder has its session) or that the host's index shows dead",
		],
		"daemon/containment/egress-stats.ts": [1, "dd4fd74c", OWN_TEMP],
		"daemon/containment/exec-pin.ts": [1, "84275343", OWN_TEMP],
		"daemon/containment/fleet-cli.ts": [
			3,
			"9b2e92b0",
			"the agents command's own temporary, staging and refresh folders under the mfw home, on the owner's command",
		],
		"daemon/containment/fleet-config.ts": [
			7,
			"7404078f",
			"in the host login folder only files mfw made, stale leftovers of the CLI and its own block records; in a launch, its own state beside the clone of its run",
		],
		"daemon/containment/fleet-paths.ts": [
			1,
			"dd4fd74c",
			"the temporary file of the host state file being written",
		],
		"daemon/containment/fleet-pin.ts": [1, "e40ca6ef", HOST_FILES],
		"daemon/containment/fleet-template.ts": [
			2,
			"9795fe4e",
			"the agents' template under the mfw home and its trash, on the owner's refresh",
		],
		"daemon/containment/host-caps.ts": [1, "e896e47a", OWN_TEMP],
		"daemon/containment/oneshot-agent.ts": [1, "0eb9f647", OWN_TEMP],
		"daemon/containment/pinned-fs.ts": [
			4,
			"380405d4",
			"helpers: each caller passes the lane's checked folders, the agents command's own, or the folder of its own launch; no link is followed",
		],
		"daemon/containment/probe-child.ts": [
			2,
			"26533422",
			"a marker the probe itself made",
		],
		"daemon/containment/seccomp.ts": [1, "a0e4227a", OWN_TEMP],
		"daemon/critic-inference.ts": [1, "da264225", OWN_TEMP],
		"daemon/database-binding.ts": [
			2,
			"0aca3814",
			"inside .mfw, after `assertPlainStateDir`; never onto something there",
		],
		"daemon/deploy-mfw.ts": [
			8,
			"e7eca88b",
			"mfw's own build output, from the owner's config",
		],
		"daemon/deployment-smoke.ts": [1, "9e9c840e", OWN_TEMP],
		"daemon/host-git/fetch.ts": [1, "52b92e1b", OWN_TEMP],
		"daemon/host-git/landing.ts": [
			5,
			"dbb77e73",
			"the host's landing area and its own index",
		],
		"daemon/host-registry.ts": [2, "9d3324a5", HOST_FILES],
		"daemon/maintenance.ts": [
			1,
			"e81dbad9",
			"a run folder inside .mfw, after `assertPlainStateDir`; the id is checked by `registry.runDir`, and the state guard follows no link",
		],
		"daemon/remote-agent-host.ts": [4, "907817f0", HOST_FILES],
		"daemon/remote-workspace.ts": [
			10,
			"c48bf5e1",
			"its own temporaries and the run's mirror, whose path the registry and `outOfReach` admit; `rmdir` takes only folders that are empty; a download in this run's folder, named by a checked digest, takes its final name once it is shown whole",
		],
		"daemon/run-engine.ts": [
			1,
			"52580b45",
			"the report in a parent run's folder, which the registry gives only when it is this repository's",
		],
		"daemon/run-workspace/caches.ts": [
			1,
			"064e32a9",
			"inside a clone being seeded",
		],
		"daemon/run-workspace/clone-impl.ts": [
			5,
			"6f0ce8c4",
			"a clone whose host-only marker names this repository, or one this call just made",
		],
		"daemon/run-workspace/clone-record.ts": [1, "49e2c7a5", MARKER_WRITER],
		"daemon/run-workspace/rebase-clone.ts": [1, "84275343", OWN_TEMP],
		"daemon/run-workspace/remove-tree.ts": [
			2,
			"8204825f",
			"the helper the others call",
		],
		"daemon/run-workspace/role-clone.ts": [
			1,
			"b801a339",
			"a read-only clone whose marker names this repository",
		],
		"daemon/run-workspace/seed.ts": [
			5,
			"5fa4445b",
			"only a folder this call created exclusively, and the list and pack it wrote in it",
		],
		"daemon/run-workspace/verifier-clone.ts": [
			2,
			"def31270",
			"verification clones whose marker names this repository",
		],
		"daemon/run-workspace/wip-helper-install.ts": [1, "82985dff", OWN_TEMP],
		"daemon/run-workspace/wip-helper.ts": [
			4,
			"cc4f8538",
			"inside the sandbox's own outbox",
		],
		"daemon/runpod-account-service.ts": [
			2,
			"33645533",
			"the key folder of a lease the account recorded for this binding and run",
		],
		"daemon/runpod-remote-runtime.ts": [2, "ec4a1fdb", "runs inside the Pod"],
		"daemon/ssh-transport.ts": [1, "81641712", OWN_TEMP],
		"daemon/tasks/extras.ts": [3, "151d08d7", BOARD_FILES],
		"daemon/tasks/index.ts": [4, "0b9d865f", STATE_FILES],
		"daemon/verify-host-amd.ts": [1, "833fd1b6", OWN_TEMP],
		"daemon/verify-runpod-live.ts": [1, "561c54d0", OWN_TEMP],
		"db/maintenance.ts": [
			3,
			"4ea8775f",
			"backups under .mfw, refused through a link",
		],
		"db/migration-source.ts": [5, "f7cad7a6", "the host's unpacked migrations"],
	},
	writes: {
		"board-core/confined.ts": [
			1,
			"238c1ccd",
			"the guard itself: the open its own append goes through",
		],
		"board-core/fsatomic.ts": [1, "959eb567", "the definition"],
		"board-core/kernel-lock.ts": [1, "2d07ac3d", LOCK_FILE],
		"board-core/store.ts": [
			2,
			"e0e67b33",
			"a board document through the board's guard; the id counter through the state guard",
		],
		"core/fsatomic.ts": [1, "959eb567", "the definition"],
		"daemon/agent-host.ts": [
			12,
			"f5af6bcb",
			"files in the run's own folder, and in the control folder only under records that name this folder",
		],
		"daemon/agents/bridges/acp-bridge.ts": [
			3,
			"91c7ab29",
			"the bridge's temporary folder, and agent config in a launch folder that is not a git checkout",
		],
		"daemon/agents/drivers/app-server-driver.ts": [
			1,
			"05bb1394",
			"the events file of the run folder the driver was started with",
		],
		"daemon/agents/drivers/claude-driver.ts": [
			1,
			"05bb1394",
			"the events file of the run folder the driver was started with",
		],
		"daemon/auth/cli.ts": [1, "165c9fc4", HOST_FILES],
		"daemon/auth/service.ts": [1, "165c9fc4", HOST_FILES],
		"daemon/board-config-edit.ts": [2, "c86658e7", BOARD_FILES],
		"daemon/board-layout.ts": [1, "fbda5551", STATE_FILES],
		"daemon/boot.ts": [
			1,
			"238c1ccd",
			"this repository's own .git/info/exclude, through the guard for its .git folder",
		],
		"daemon/brain-runtime/brain-socket.ts": [
			1,
			"7bb0615d",
			"this server's own turn folders",
		],
		"daemon/brain-runtime/chat-budget.ts": [1, "b365e52d", HOST_FILES],
		"daemon/brain-runtime/fake-brain.ts": [
			1,
			"8ee88e40",
			"the scripted test brain's own counter",
		],
		"daemon/brain-runtime/runtime.ts": [
			2,
			"ce7afadc",
			"files of a turn run this server made",
		],
		"daemon/brain-runtime/turn-run.ts": [
			1,
			"6a274f6a",
			"files of a turn run this server made",
		],
		"daemon/brain.ts": [
			2,
			"e515250c",
			"the folder of a call this server is making, from `registry.runDir`",
		],
		"daemon/config.ts": [1, "075cc416", HOST_FILES],
		"daemon/containment/agent-launch-run.ts": [
			1,
			"fa03296a",
			"a counter in the folder of the run being launched",
		],
		"daemon/containment/agent-launch.ts": [1, "5f532924", OWN_TEMP],
		"daemon/containment/agent-preflight.ts": [2, "577a0d0d", OWN_TEMP],
		"daemon/containment/brain-launch.ts": [
			2,
			"0f722b90",
			"files in the control folder of the run being launched",
		],
		"daemon/containment/brain-transcript.ts": [
			3,
			"585a63dc",
			"the store of one binding (`projectRef`), never found by session id alone",
		],
		"daemon/containment/dev-env-build.ts": [1, "7eff9755", OWN_TEMP],
		"daemon/containment/dev-env-cache.ts": [
			3,
			"ef0f50a4",
			"the host's cache, keyed by the repository's real path",
		],
		"daemon/containment/dev-env-deps.ts": [
			2,
			"1ac02bba",
			"the host's dependency cache",
		],
		"daemon/containment/dev-env-trust.ts": [1, "b8067482", HOST_FILES],
		"daemon/containment/egress-run.ts": [
			1,
			"a1e46579",
			"the host's proxy index",
		],
		"daemon/containment/egress-stats.ts": [1, "a1e46579", OWN_TEMP],
		"daemon/containment/exec-pin.ts": [1, "7552c482", OWN_TEMP],
		"daemon/containment/fleet-cli.ts": [
			1,
			"b6cbd267",
			"the agents' template under the mfw home, on the owner's command",
		],
		"daemon/containment/fleet-config.ts": [
			5,
			"9cb78dad",
			"the folder of the launch being made, beside the clone of its run, with copies of the host template",
		],
		"daemon/containment/fleet-paths.ts": [
			1,
			"a1e46579",
			"a host state file under the mfw home, by way of its temporary",
		],
		"daemon/containment/fleet-template.ts": [
			1,
			"8ad8ce8b",
			"the snapshot of the host's template that the owner is shown",
		],
		"daemon/containment/host-caps.ts": [2, "eb3334f3", OWN_TEMP],
		"daemon/containment/run-liveness.ts": [
			1,
			"1020257c",
			"the process record in the folder of the run being launched",
		],
		"daemon/containment/seccomp.ts": [1, "efb661e8", OWN_TEMP],
		"daemon/credentials.ts": [2, "3ddd75d7", HOST_FILES],
		"daemon/default-board-config.ts": [1, "3956ae2a", BOARD_FILES],
		"daemon/deploy-mfw.ts": [
			3,
			"f9bae1e4",
			"mfw's own build output, from the owner's config",
		],
		"daemon/deployment-smoke.ts": [2, "4547c58c", OWN_TEMP],
		"daemon/host-registry.ts": [1, "b365e52d", HOST_FILES],
		"daemon/kernel-lock.ts": [1, "2d07ac3d", LOCK_FILE],
		"daemon/ownership.ts": [
			1,
			"377bce68",
			"a run clone's marker, only one made for the path the owner says the project moved from",
		],
		"daemon/remote-execution-support.ts": [
			1,
			"561006ce",
			"the local folder of a run being launched or collected",
		],
		"daemon/remote-workspace.ts": [
			8,
			"1949baf7",
			"the run's mirror, whose path the registry and `outOfReach` admit; a download into this run's folder, named by a checked digest",
		],
		"daemon/reopen-policy.ts": [
			1,
			"075cc416",
			"the host's approvals, filed under the repository's path",
		],
		"daemon/resources/identity.ts": [
			1,
			"3956ae2a",
			"project.json of the repository being attached or adopted, and of no other",
		],
		"daemon/run-registry.ts": [
			1,
			"0d7bff66",
			"meta.json in a run folder named by a checked id",
		],
		"daemon/run-workspace/caches.ts": [
			1,
			"f01d09ed",
			"inside a clone being seeded",
		],
		"daemon/run-workspace/clone-impl.ts": [
			2,
			"b4152883",
			"a clone this call makes",
		],
		"daemon/run-workspace/clone-record.ts": [1, "b6cbd267", MARKER_WRITER],
		"daemon/run-workspace/role-clone.ts": [
			2,
			"2154c91b",
			"a read-only clone this call makes, and its marker",
		],
		"daemon/run-workspace/seed.ts": [
			3,
			"4fd6887d",
			"only a folder this call created exclusively",
		],
		"daemon/run-workspace/verifier-clone.ts": [
			1,
			"52f7b899",
			"the marker of a clone this call makes",
		],
		"daemon/run-workspace/wip-helper-install.ts": [1, "a9095f7d", HOST_FILES],
		"daemon/run-workspace/wip-helper.ts": [
			3,
			"5a2e23b3",
			"inside the sandbox's own outbox",
		],
		"daemon/run-workspace/wip-snapshot.ts": [
			1,
			"5bfa40e4",
			"the request file in a run folder the registry admits",
		],
		"daemon/runpod-remote-runtime.ts": [5, "ca14bca6", "runs inside the Pod"],
		"daemon/ssh-transport.ts": [1, "3a5e47fe", HOST_FILES],
		"daemon/tasks/acceptance.ts": [1, "3956ae2a", BOARD_FILES],
		"daemon/tasks/extras.ts": [2, "f4345dd6", BOARD_FILES],
		"daemon/tasks/key.ts": [1, "2cd0940e", STATE_FILES],
		"daemon/tasks/provenance-fields.ts": [1, "3956ae2a", BOARD_FILES],
		"daemon/tasks/routing-fields.ts": [1, "3956ae2a", BOARD_FILES],
		"daemon/tasks/run-state.ts": [1, "a512a2ec", STATE_FILES],
		"daemon/triggers/arming.ts": [1, "b365e52d", HOST_FILES],
		"db/migration-source.ts": [3, "884958c8", "the host's unpacked migrations"],
	},
	tmux: {
		"daemon/agent-host.ts": [
			5,
			"8059d6ff",
			"launch is refused over another folder's session; ownership is by the folder a session started in",
		],
		"daemon/auth/cli.ts": [
			1,
			"d0923e85",
			"lists sessions to refuse owner setup; acts on none",
		],
	},
	ssh: {
		"daemon/spend-accrual.ts": [
			1,
			"46a02472",
			"a list of target kinds, not a command",
		],
		"daemon/ssh-transport.ts": [
			1,
			"5c37915a",
			"the one place an ssh command line is built, for a host the owner registered",
		],
	},
	pushes: {
		"daemon/doctor/run.ts": [
			1,
			"6128ad3c",
			"the name of a check, not a command",
		],
		"daemon/host-git/push.ts": [2, "9d891901", "the definition"],
		"daemon/merge-queue.ts": [
			1,
			"84b8f367",
			"this project's own integration branch; a job another repository was given never reaches it",
		],
	},
	runfolders: {
		"daemon/database-binding.ts": [
			3,
			"e9714c4b",
			"writes, on the owner's adoption, the folders that moved with the repository; nothing is done with them here",
		],
		"daemon/merge-queue.ts": [
			3,
			"98ddc9a1",
			"read raw, then passed through `ownRunPath` before any git runs there",
		],
		"db/schema.ts": [2, "b9521996", "the columns themselves"],
	},
	guards: {
		"daemon/adopt-cli.ts": [
			2,
			"9fc1189e",
			"before anything is adopted: plain .mfw, and not one folder under two paths",
		],
		"daemon/agent-host.ts": [
			3,
			"17b9eacd",
			"refuses a launch over another folder's session; says whose processes are whose",
		],
		"daemon/boot.ts": [
			10,
			"35c062dc",
			"the wiring: links, who is the newcomer, which folders are one (a configured one is only read), whose lease, run paths, held runs",
		],
		"daemon/database-binding.ts": [
			4,
			"8b7aea41",
			"plain .mfw before each move into or out of it; the newcomer proof",
		],
		"daemon/finalize/step-runner.ts": [
			1,
			"5fdd51a6",
			"whose processes the sweep may signal",
		],
		"daemon/host-remote-runs.ts": [1, "7635463b", "which runs get a held note"],
		"daemon/maintenance.ts": [
			1,
			"549839bb",
			"plain .mfw before anything there is pruned",
		],
		"daemon/merge-queue.ts": [
			7,
			"ac12e5a6",
			"a held job is not settled, taken, ended as landed or withdrawn by the host, whatever a red branch or a new check would let through, and the review says it is held; a rebase folder is bounded",
		],
		"daemon/ownership.ts": [8, "fded22e9", "the definitions"],
		"daemon/project-dispatch-admission.ts": [
			5,
			"8b235c2c",
			"capacity of a held run is not released; and a note says only the owner can end a run only for a run row of this desk that is over or held",
		],
		"daemon/run-engine.ts": [
			9,
			"6ad66d9c",
			"what counts as out of reach, asked before a machine or process is acted on",
		],
		"daemon/run-registry.ts": [
			5,
			"3943b0e3",
			"run ids as path names, and every row's folders",
		],
		"daemon/supervisor.ts": [
			4,
			"14497be9",
			"a held run is neither watched nor finalized",
		],
	},
};
// end of REVIEWED

describe("every way the daemon can act outside a project has been looked at", () => {
	const files = sourceFiles();

	for (const what of Object.keys(SCANS) as (keyof typeof SCANS)[])
		test(`${what}: no new call, none aimed elsewhere, and none that is gone`, () => {
			const found = scanned(files, SCANS[what]);
			const reviewed = REVIEWED[what];
			const changed = Object.keys({ ...found, ...reviewed })
				.sort()
				.filter(
					(file) =>
						found[file]?.calls.length !== reviewed[file]?.[0] ||
						found[file]?.digest !== reviewed[file]?.[1],
				)
				.map((file) =>
					[
						`${file}: reviewed [${reviewed[file]?.slice(0, 2) ?? "nothing"}], found [${found[file] ? [found[file].calls.length, found[file].digest] : "nothing"}]`,
						...(found[file]?.calls.map((c) => `    ${c.slice(0, 200)}`) ?? []),
					].join("\n"),
				);
			// Decide whose each call acts on (`ownership.ts`), guard it, then record
			// the count and digest shown here with the reason.
			expect(changed.join("\n")).toBe("");
			for (const [, , why] of Object.values(reviewed))
				expect(why.length).toBeGreaterThan(10);
		});

	/** The scan itself, on the kinds of change it must not let through. */
	test("the scan sees each kind of change it claims to", () => {
		const seen = (what: keyof typeof SCANS, text: string) =>
			callsIn(codeOf(text), SCANS[what]).length;
		for (const [what, text] of [
			["deletes", "await rm(p, { recursive: true });"],
			["deletes", "await rename(a, b);"],
			["deletes", "await fsp.rm(p);"],
			["deletes", "await Bun.file(p).delete();"],
			["writes", 'await writeFile(p, "x");'],
			["writes", 'await appendFile(p, "x");'],
			["writes", "await cp(a, b);"],
			["writes", "await copyFile(a, b);"],
			["writes", 'await Bun.write(p, "x");'],
			["writes", "await stateFiles(dir).writeAtomic(path, text);"],
			["writes", "await files.appendWithin(path, line);"],
			[
				"writes",
				"await files.openFile(path, constants.O_RDWR | constants.O_CREAT);",
			],
			[
				"writes",
				"await files\n.openFile(\npath,\nconstants.O_WRONLY | constants.O_TRUNC,\n);",
			],
			["deletes", "await own.removeWithin(path, { force: true });"],
			["deletes", "await own.removeEmptyDir(dir);"],
			["deletes", "await files.renameWithin(from, to);"],
			["signals", "process.kill(pid, 9);"],
			["signals", 'child.kill("SIGKILL");'],
			["signals", 'Bun.spawn(["tmux", "-L", s, "kill-server"]);'],
			["signals", 'run(["kill-window", "-t", t]);'],
			["ssh", 'Bun.spawn(["ssh", host, command]);'],
			["pushes", 'await git(["push", "origin", "main"], cwd);'],
			["runfolders", 'const q = "SELECT workspace_path FROM runs";'],
			["guards", "await assertPlainStateDir(root);"],
		] as const)
			expect([text, seen(what, text)]).toEqual([text, 1]);
		// A comment is not a call, and `map.delete(key)` removes no file.
		expect(seen("deletes", "// rm(everything)\nseen.delete(key);")).toBe(0);
		// Opening to read writes nothing, whatever the next statement opens.
		expect(
			seen(
				"writes",
				"await files.openFile(path, constants.O_RDONLY);\nconst f = constants.O_WRONLY;",
			),
		).toBe(0);
		// A move through the guard keeps both ends in the digest.
		const moved = (to: string) =>
			scanned([["x", `await f.renameWithin(a, ${to});`]], SCANS.deletes).x
				?.digest;
		expect(moved("b")).not.toBe(moved("c"));
		// The same call aimed at something else has another digest.
		const digest = (text: string) =>
			scanned([["x", text]], SCANS.deletes).x?.digest;
		expect(digest("await rm(ownTemp);")).not.toBe(digest("await rm(root);"));
		expect(digest("await rm(join(\n  a,\n  b), o);")).toBe(
			digest("await rm(join( a, b), { force: true });"),
		);
	});

	/** The server must hand each guard what it needs: none of them is optional there. */
	test("the server wires every ownership guard in", () => {
		const boot = codeOf(
			readFileSync(join(import.meta.dir, "..", "src", "boot.ts"), "utf8"),
		);
		const built = (name: string) => {
			const parts = boot.split(`new ${name}(`);
			expect([name, parts.length]).toEqual([name, 2]);
			return (parts[1] as string).slice(0, 1_500);
		};
		expect(built("RunRegistry")).toMatch(/places: \{ root, workspaceRoot \}/);
		// A project's host knows its binding. The one other only asks whether a
		// session is alive.
		expect(boot.match(/new AgentHost\(/g)).toHaveLength(2);
		expect(boot).toContain("new AgentHost(plog, { projectRef: ownRef });");
		expect(boot.match(/\blivenessHost\.\w+/g)).toEqual([
			"livenessHost.sessionLiveness",
		]);
		expect(built("MergeQueue")).toContain("heldElsewhere: mergeClaim,");
		expect(built("MergeQueue")).toContain(
			"ownRunPath: (path) => registry.ownRunPath(path),",
		);
		expect(boot).toContain("registry.judgeHeld(");
		expect(built("BudgetService")).toContain("ref: ownRef,");
		expect(built("BrainRuntime")).toContain("projectRef: ownRef,");
		expect(built("RunEngine")).toMatch(/projectId: ownRef,\s+legacyProject:/);
		expect(boot).toContain("await assertPlainStateDir(root);");
		expect(boot).toContain("await assertBoardStaysInside(boardDir);");
		expect(boot).toContain("leaseCostFor(");
		expect(boot).not.toMatch(/\.leaseCost\(ref\)/);
	});
});
