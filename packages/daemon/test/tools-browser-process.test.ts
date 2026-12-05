/**
 * The browser a check starts ends with it, however the check ends, and takes its
 * whole process group along. Nothing else is signalled. A shell script that
 * starts two children stands in for the browser.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnBrowser } from "../../../tools/browser-process.ts";

const MODULE = resolve(import.meta.dir, "../../../tools/browser-process.ts");

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const alive = (pid: number): boolean => {
	try {
		// A zombie still takes a signal: it runs nothing.
		return !/^\d+ \(.*\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
	} catch {
		return false;
	}
};

async function until(cond: () => boolean, ms = 10_000): Promise<boolean> {
	const deadline = Date.now() + ms;
	while (!cond()) {
		if (Date.now() > deadline) return false;
		await Bun.sleep(20);
	}
	return true;
}

async function fixture() {
	const dir = await mkdtemp(join(tmpdir(), "mfw-browser-process-"));
	const pids = join(dir, "pids");
	const browser = join(dir, "browser.sh");
	// Itself, a child, and a grandchild whose parent is gone.
	await writeFile(
		browser,
		`#!/bin/sh
sleep 600 &
child=$!
( sleep 600 & echo $! > "${dir}/grandchild" )
echo "$$ $child $(cat "${dir}/grandchild")" > "${pids}.new"
mv "${pids}.new" "${pids}"
[ "$1" = ends ] && exit 0
wait
`,
	);
	await chmod(browser, 0o755);
	const started = async () => {
		expect(await until(() => existsSync(pids))).toBe(true);
		return readFileSync(pids, "utf8").trim().split(" ").map(Number);
	};
	const strays: number[] = [];
	cleanups.push(async () => {
		// Only what the script recorded as its own.
		const own = existsSync(pids)
			? readFileSync(pids, "utf8").trim().split(" ").map(Number)
			: [];
		for (const pid of [...own, ...strays])
			if (alive(pid)) process.kill(pid, "SIGKILL");
		await rm(dir, { recursive: true, force: true });
	});
	return { dir, browser, started, strays };
}

describe("a browser that is not there", () => {
	test.each([
		["a path with nothing at it", "/no/such/folder/chromium"],
		["a name that is on no PATH", "mfw-no-such-browser"],
		["a file that cannot be run", import.meta.path],
	])("%s is refused at once, with the reason", (_what, binary) => {
		expect(() =>
			spawnBrowser([binary, "--headless"], { PATH: process.env.PATH }),
		).toThrow(
			`no browser to start: ${binary} is not a program that can be run`,
		);
	});

	test("is looked for on the PATH the browser is given", () => {
		expect(() => spawnBrowser(["sleep", "600"], { PATH: "" })).toThrow(
			"no browser to start: sleep",
		);
	});
});

describe("a browser started for a check", () => {
	test("is ended with its whole group when it is stopped, and nothing else is", async () => {
		const f = await fixture();
		const bystander = Bun.spawn(["sleep", "600"], { detached: true });
		f.strays.push(bystander.pid);
		const browser = spawnBrowser([f.browser], { PATH: process.env.PATH });
		const own = await f.started();
		expect(own.map(alive)).toEqual([true, true, true]);
		await browser.stop();
		expect(own.map(alive)).toEqual([false, false, false]);
		expect(alive(bystander.pid)).toBe(true);
		bystander.kill("SIGKILL");
		await bystander.exited;
		// Again, and on one already gone: nothing to do.
		await browser.stop();
	}, 30_000);

	test("takes what it left in its group along when it ends by itself", async () => {
		const f = await fixture();
		const browser = spawnBrowser([f.browser, "ends"], {
			PATH: process.env.PATH,
		});
		const own = await f.started();
		await browser.exited;
		expect(await until(() => !own.some(alive))).toBe(true);
	}, 30_000);

	test.each([
		["is killed outright", "wait", "SIGKILL"],
		["is told to stop", "wait", "SIGTERM"],
		["is hung up on", "wait", "SIGHUP"],
		["is interrupted", "wait", "SIGINT"],
		["throws", "throw", null],
		["exits without stopping it", "exit", null],
		["has its whole process group killed", "wait", "group"],
	] as const)(
		"ends when the check %s",
		async (_what, then, signal) => {
			const f = await fixture();
			const check = join(f.dir, "check.ts");
			// It starts another long process after the browser, as a server is.
			await writeFile(
				check,
				`import { existsSync, writeFileSync } from "node:fs";
import { spawnBrowser } from ${JSON.stringify(MODULE)};
spawnBrowser([${JSON.stringify(f.browser)}], { PATH: process.env.PATH });
const server = Bun.spawn(["sleep", "600"], { detached: true });
writeFileSync(${JSON.stringify(join(f.dir, "server"))}, String(server.pid));
while (!existsSync(${JSON.stringify(join(f.dir, "pids"))})) await Bun.sleep(20);
if (${JSON.stringify(then)} === "throw") throw new Error("the check failed");
if (${JSON.stringify(then)} === "exit") process.exit(3);
await Bun.sleep(600_000);
`,
			);
			const run = Bun.spawn([process.execPath, check], {
				detached: true,
				stdout: "ignore",
				stderr: "ignore",
			});
			f.strays.push(run.pid);
			const own = await f.started();
			expect(await until(() => existsSync(join(f.dir, "server")))).toBe(true);
			const server = () => Number(readFileSync(join(f.dir, "server"), "utf8"));
			expect(await until(() => server() > 0)).toBe(true);
			f.strays.push(server());
			if (signal === "group") process.kill(-run.pid, "SIGKILL");
			else if (signal) run.kill(signal);
			await run.exited;
			expect(await until(() => !own.some(alive))).toBe(true);
			// The check's other process is not the guard's to end.
			expect(alive(server())).toBe(true);
		},
		30_000,
	);
});
