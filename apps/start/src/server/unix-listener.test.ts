import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, lstatSync } from "node:fs";
import {
	mkdir,
	mkdtemp,
	readFile,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * One server's socket is never another's while it lives, whether or not it
 * answers. Bun reports every refused connect as ENOENT, so a live server whose
 * queue is full looked like no server at all, and a second start took its
 * socket. Each server here is a process of its own, on a socket in a new
 * temporary home.
 */

const LISTENER = join(import.meta.dir, "unix-listener.ts");
const dirs: string[] = [];
const servers: ReturnType<typeof Bun.spawn>[] = [];
const sockets: net.Socket[] = [];
const survivors: number[] = [];

afterEach(async () => {
	for (const s of sockets.splice(0)) s.destroy();
	for (const pid of survivors.splice(0))
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// gone already
		}
	for (const child of servers.splice(0)) {
		child.kill("SIGKILL");
		await child.exited;
	}
	for (const dir of dirs.splice(0))
		await rm(dir, { recursive: true, force: true });
});

async function place() {
	const dir = await mkdtemp(join(tmpdir(), "mfw-listener-"));
	dirs.push(dir);
	const home = join(dir, "mfw");
	return { dir, home, socket: join(home, "serve", "mfw.sock") };
}

/** A child a server starts that outlives it, as a tmux server does. */
const SURVIVOR = `const left = Bun.spawn(["sleep", "30"], { stdio: ["ignore", "ignore", "ignore"], detached: true });
	console.log("left " + left.pid);
	left.unref();`;

/** A server process on the socket; what it said when it had started or not. */
async function start(
	at: { home: string; socket: string },
	name: string,
	then = "",
) {
	const child = Bun.spawn(
		[
			process.execPath,
			"-e",
			`const { startUnixListener } = await import(${JSON.stringify(LISTENER)});
			try {
				await startUnixListener(${JSON.stringify(at.socket)}, ${JSON.stringify(at.home)}, () => new Response(${JSON.stringify(name)}));
				${then}
				console.log("listening");
				setInterval(() => {}, 1000);
			} catch (e) {
				console.log("refused: " + e.message);
				process.exit(1);
			}`,
		],
		{ stdout: "pipe", stderr: "inherit" },
	);
	servers.push(child);
	const reader = child.stdout.getReader();
	let text = "";
	while (!/^(listening|refused: .*)$/m.test(text)) {
		const { value, done } = await reader.read();
		if (done) break;
		text += new TextDecoder().decode(value);
	}
	const lines = text.trim().split("\n");
	for (const line of lines)
		if (line.startsWith("left ")) survivors.push(Number(line.slice(5)));
	return { child, said: lines.at(-1) ?? "" };
}

const answers = (socket: string) =>
	fetch("http://localhost/", { unix: socket }).then((r) => r.text());

/**
 * What answers once a connect is taken again. A server that was stopped with a
 * full queue first has to run and work through it, and until it has, a connect
 * is refused as it was while it was stopped.
 */
async function answersAgain(socket: string): Promise<string> {
	const deadline = Date.now() + 20_000;
	for (;;) {
		try {
			return await answers(socket);
		} catch (e) {
			const { code } = e as { code?: string };
			if (code !== "FailedToOpenSocket" || Date.now() > deadline) throw e;
			await Bun.sleep(20);
		}
	}
}

/** Connect until one is refused: the server's queue is then full. */
async function fillQueue(socket: string): Promise<boolean> {
	for (let i = 0; i < 6000; i++) {
		const connected = await new Promise<boolean>((done) => {
			const s = net.connect({ path: socket });
			s.once("connect", () => {
				sockets.push(s);
				done(true);
			});
			s.once("error", () => done(false));
		});
		if (!connected) return true;
	}
	return false;
}

const taken = (socket: string) =>
	`refused: another server is already listening on ${socket}`;

describe("the private socket stays with the server that holds it", () => {
	test("while it answers", async () => {
		const at = await place();
		expect((await start(at, "first")).said).toBe("listening");
		expect((await start(at, "second")).said).toBe(taken(at.socket));
		expect(await answers(at.socket)).toBe("first");
	}, 30_000);

	test("while it is alive and answers nobody, its queue full", async () => {
		const at = await place();
		const first = await start(at, "first");
		const inode = lstatSync(at.socket).ino;
		first.child.kill("SIGSTOP");
		expect(await fillQueue(at.socket)).toBe(true);

		const second = await start(at, "second");
		expect(second.said).toBe(taken(at.socket));
		expect(await second.child.exited).toBe(1);
		expect(lstatSync(at.socket).ino).toBe(inode);

		first.child.kill("SIGCONT");
		for (const s of sockets.splice(0)) s.destroy();
		expect(await answersAgain(at.socket)).toBe("first");
	}, 30_000);

	test("and not a moment longer: a killed server's socket is replaced at once, whatever of it lives on", async () => {
		const at = await place();
		const first = await start(at, "first", SURVIVOR);
		expect(first.said).toBe("listening");
		first.child.kill("SIGKILL");
		await first.child.exited;
		const [left] = survivors;
		// What it started is still running, and holds nothing of the socket's.
		expect(process.kill(left as number, 0)).toBe(true);
		expect(existsSync(at.socket)).toBe(true);
		expect((await start(at, "second")).said).toBe("listening");
		expect(await answers(at.socket)).toBe("second");
	}, 30_000);

	test("a link where its lock goes is refused, and what it points at is left", async () => {
		const at = await place();
		await mkdir(join(at.home, "serve"), { recursive: true, mode: 0o700 });
		const victim = join(at.dir, "victim");
		await writeFile(victim, "keep me\n");
		await symlink(victim, `${at.socket}.lock`);
		expect((await start(at, "first")).said).toBe(
			`refused: ${at.socket}.lock exists and is not a file owned by this user. Fix: move it away, or choose another MFW_LISTEN_SOCKET`,
		);
		expect(await readFile(victim, "utf8")).toBe("keep me\n");
		expect(existsSync(at.socket)).toBe(false);
	}, 30_000);
});
