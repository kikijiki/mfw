/**
 * Faults of the codex lane that no look at it can be made to find: its lock
 * held by someone who does not let go, and a disk with no room. Throwaway
 * homes only.
 */
import { spyOn } from "bun:test";
import * as fs from "node:fs";
import { dirname, join } from "node:path";

/** The lock file of the lane of `home`. */
export const laneLock = (home: string) =>
	join(home, "agents-state/fleet/codex.lane.db");

/** Another process takes the lane's lock and keeps it until it is ended. */
export async function holdLaneLock(home: string, scratch: string) {
	fs.mkdirSync(dirname(laneLock(home)), { recursive: true });
	const script = join(scratch, "hold-lock.ts");
	fs.writeFileSync(
		script,
		`import { Database } from "bun:sqlite";
const db = new Database(${JSON.stringify(laneLock(home))}, { create: true });
db.run("BEGIN EXCLUSIVE");
process.stdout.write("held");
Bun.sleepSync(120_000);
`,
	);
	const proc = Bun.spawn([process.execPath, script], { stdout: "pipe" });
	const first = await proc.stdout.getReader().read();
	if (!first.value) throw new Error("the lock was never taken");
	return proc;
}

/**
 * Every write of a new file among the lane's records fails as on a full disk.
 * Restore the spy to make room again.
 */
export function diskFull(home: string) {
	const records = `${dirname(laneLock(fs.realpathSync(home)))}/`;
	const write = fs.writeFileSync as (...args: unknown[]) => void;
	return spyOn(fs, "writeFileSync").mockImplementation(((
		...args: unknown[]
	) => {
		const path = String(args[0]);
		if (path.startsWith(records)) {
			throw Object.assign(new Error("ENOSPC: no space left on device"), {
				code: "ENOSPC",
				path,
			});
		}
		write(...args);
	}) as never);
}
