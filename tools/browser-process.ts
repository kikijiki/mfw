/**
 * A headless browser a check or a smoke starts, which cannot outlive it.
 *
 * It runs in a process group of its own, under a guard: a small shell that
 * holds the reading end of a pipe from the harness. That pipe closes however the
 * harness ends (done, a throw, `process.exit`, a signal, SIGKILL, a runner's
 * time limit), and the guard then ends its own group: the browser and what the
 * browser started in it. Nothing outside that group is signalled.
 */

// Shell built-ins only, so the browser's own environment is enough. The group
// is named by the guard's own id: were the guard not its leader, there would be
// no such group, and nothing would be signalled.
const GUARD = `
exec 3<&0
"$@" </dev/null 3<&- &
browser=$!
{ while read -r _ <&3; do :; done; kill -KILL -- "-$$"; } &
exec 3<&-
wait "$browser"
kill -KILL -- "-$$"
`;

export interface BrowserProcess {
	/** The guard's id, which is also the id of the browser's process group. */
	readonly pid: number;
	/** Settles once the guard is gone: after `stop`, or when the browser ends. */
	readonly exited: Promise<number>;
	/** End the browser and its whole group; settles once none of it is left. */
	stop(): Promise<void>;
}

function groupLeft(pid: number): boolean {
	try {
		process.kill(-pid, 0);
		return true;
	} catch {
		return false;
	}
}

export function spawnBrowser(
	argv: readonly string[],
	env: Record<string, string | undefined>,
): BrowserProcess {
	// Said here: behind the guard, a program that is not there would only be a
	// browser that never comes up.
	const binary = argv[0] ?? "";
	if (!Bun.which(binary, { PATH: env.PATH ?? "" }))
		throw new Error(
			`no browser to start: ${binary} is not a program that can be run`,
		);
	const guard = Bun.spawn(
		["/bin/sh", "-c", GUARD, "mfw-browser-guard", ...argv],
		{ env, stdin: "pipe", stdout: "ignore", stderr: "ignore", detached: true },
	);
	return {
		pid: guard.pid,
		exited: guard.exited,
		async stop() {
			// The same thing the guard sees when the harness dies.
			guard.stdin.end();
			await guard.exited;
			for (let i = 0; i < 250 && groupLeft(guard.pid); i++) await Bun.sleep(20);
		},
	};
}
