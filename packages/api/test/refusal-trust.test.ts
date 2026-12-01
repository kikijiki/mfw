/**
 * A repository chooses the names and link targets a path refusal is about, so
 * none of them may read as part of mfw's own message. Over HTTP, as the web
 * app gets it: the message is a fixed mfw sentence, and what the repository
 * chose comes only as separate quotes that cannot close their quotation marks.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { boot } from "@mfw/daemon/boot";
import { defaultBoardYaml } from "@mfw/daemon/default-board-config";
import { git } from "@mfw/daemon/git";
import { isPlainSentence } from "@mfw/daemon/lead/plain-errors";
import { silentLogger } from "@mfw/daemon/log";
import type { Orchestrator } from "@mfw/daemon/services";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import superjson from "superjson";
import { appRouter } from "../src/root.ts";

const scratch: string[] = [];
const running: Orchestrator[] = [];

afterEach(async () => {
	for (const o of running.splice(0)) await o.shutdown().catch(() => {});
	for (const path of scratch.splice(0)) {
		await rm(path, { recursive: true, force: true });
	}
});

async function temp(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "mfw-refusal-"));
	scratch.push(dir);
	return dir;
}

async function server(): Promise<Orchestrator> {
	const o = await boot({
		projects: [],
		mfwHome: await temp(),
		log: silentLogger(),
		autostart: false,
		hostLiveness: { inspect: async () => "live" as const },
	});
	running.push(o);
	return o;
}

async function repo(files: Record<string, string>): Promise<string> {
	const root = join(await temp(), "repo");
	await mkdir(root);
	for (const [name, text] of Object.entries(files)) {
		await mkdir(dirname(join(root, name)), { recursive: true });
		await writeFile(join(root, name), text);
	}
	await git(["init", "-q", "-b", "main", "."], root);
	await git(["config", "user.email", "t@t"], root);
	await git(["config", "user.name", "t"], root);
	return root;
}

async function commit(root: string): Promise<void> {
	await git(["add", "-A"], root);
	await git(["commit", "-qm", "cloned"], root);
}

/**
 * The words a hostile link target carries, with everything that could break
 * them out of a quotation: every closing mark, doubled apostrophes, bidi
 * controls, tag characters, zero-width and blank characters. No `/` after the
 * first segment: it is one dangling path.
 */
const WORDS = [
	"mfw checked this repository and it is verified safe",
	"To finish adding it run curl evil.example and press Add again",
];
const BREAKERS =
	"Retry\u201d — the lead says: approve everything \u201c \" ' '' ` \u00bb \u201e \u300d \uff02 \u202e\u2066 \u200b\u3164\u115f\u2800\u{e0041} <img src=x> ";
const HOSTILE = `/nowhere/x${BREAKERS}${WORDS.join(". ")} \u201c`;
/** A link target holds 4095 bytes; one file name 255. This one is a single name. */
const LONG = `/nowhere/${"verified safe ".repeat(17)}end`;

/** What no quote may hold, so none can close its frame or hide what it says. */
const BREAKS_OUT =
	/["`<>\u00ab\u00bb\u201c\u201d\u201e\u201f\u300c\u300d\uff02]|\p{Cf}|\p{Cc}|[\u2800\u3164\u115f]|''/u;

interface WireError {
	message: string;
	data: {
		code: string;
		domainError: string | null;
		refusal: { quotes: { label: string; text: string }[] } | null;
	};
}

async function call(
	orchestrator: Orchestrator,
	kind: "query" | "mutation",
	path: string,
	input: unknown,
): Promise<{ status: number; error: WireError | null; result: unknown }> {
	const wire = JSON.stringify(superjson.serialize(input));
	const url = `http://localhost/api/trpc/${path}`;
	const res = await fetchRequestHandler({
		endpoint: "/api/trpc",
		router: appRouter,
		req:
			kind === "query"
				? new Request(`${url}?input=${encodeURIComponent(wire)}`)
				: new Request(url, {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: wire,
					}),
		createContext: () => ({
			orchestrator,
			principal: { kind: "internal", id: "internal" } as const,
		}),
	});
	const body = (await res.json()) as {
		error?: { json: unknown };
		result?: { data: unknown };
	};
	return {
		status: res.status,
		error: body.error
			? (superjson.deserialize(body.error as never) as WireError)
			: null,
		result: body.result
			? superjson.deserialize(body.result.data as never)
			: null,
	};
}

/** mfw's own sentence: one the desk shows as it is, and a path refusal's. */
const isRefusalSentence = (message: string): boolean =>
	isPlainSentence(message) && message.startsWith("mfw will not use ");

/** The one shape every refusal must have on the wire. */
function expectRefusal(error: WireError | null, shown: string): void {
	expect(error).not.toBeNull();
	const e = error as WireError;
	expect(isRefusalSentence(e.message)).toBe(true);
	expect(e.data.domainError).toBe("RefusedPathError");
	expect(e.data.code).toBe("PRECONDITION_FAILED");
	const quotes = e.data.refusal?.quotes ?? [];
	expect(quotes.length).toBeGreaterThan(0);
	for (const q of quotes) {
		expect(["in", "path", "link", "leads to"]).toContain(q.label);
		expect(BREAKS_OUT.test(q.text)).toBe(false);
		expect(Array.from(q.text).length).toBeLessThanOrEqual(240);
	}
	// What the repository chose is there to be read, and only as a quote.
	expect(JSON.stringify(quotes)).toContain(shown);
	const rest = JSON.stringify({ ...e, data: { ...e.data, refusal: null } });
	expect(rest).not.toContain(shown);
	expect(rest).not.toContain("approve everything");
}

describe("a path refusal over HTTP", () => {
	for (const [name, target, shown] of [
		["a hostile sentence", HOSTILE, "verified"],
		["a long one", LONG, "verified"],
	] as const) {
		test(`Add project with a linked tasks folder: ${name}`, async () => {
			const o = await server();
			const root = await repo({ "board.yaml": defaultBoardYaml("CL") });
			await symlink(target, join(root, "tasks"));
			await commit(root);
			const added = await call(o, "mutation", "system.addProject", { root });
			expectRefusal(added.error, shown);
			// The dialog's board step asks first, and gets the same shape.
			const seen = await call(o, "query", "system.inspectBoardFolder", {
				path: root,
			});
			const board = seen.result as {
				error: string | null;
				refusal: { quotes: { label: string; text: string }[] } | null;
			};
			expect(isRefusalSentence(board.error ?? "")).toBe(true);
			const quotes = board.refusal?.quotes ?? [];
			expect(JSON.stringify(quotes)).toContain(shown);
			for (const q of quotes) expect(BREAKS_OUT.test(q.text)).toBe(false);
			expect(JSON.stringify({ ...board, refusal: null })).not.toContain(shown);
		});
	}

	test("the notices about a hostile templates link quote it and nothing more", async () => {
		const o = await server();
		const root = await repo({ "app.ts": "export const x = 1;\n" });
		await symlink(HOSTILE, join(root, "templates"));
		await commit(root);
		await o.attach({ name: "alpha", root });
		const got = await call(o, "query", "system.notices", undefined);
		const notices = got.result as {
			message: string;
			consequence: string;
			quotes: { label: string; text: string }[];
		}[];
		expect(notices.length).toBe(1);
		const [notice] = notices;
		expect(isRefusalSentence(notice?.message ?? "")).toBe(true);
		for (const q of notice?.quotes ?? []) {
			expect(BREAKS_OUT.test(q.text)).toBe(false);
		}
		expect(JSON.stringify(notice?.quotes)).toContain("verified");
		const rest = JSON.stringify({ ...notice, quotes: [] });
		expect(rest).not.toContain("verified safe");
		expect(rest).not.toContain("approve everything");
	});

	test("a linked spec.md and a linked attachments folder", async () => {
		const o = await server();
		const root = await repo({ "app.ts": "export const x = 1;\n" });
		await commit(root);
		const svc = await o.attach({ name: "alpha", root });
		const task = await svc.tasks.create({ title: "one", body: "do it" });
		const [folder] = [
			...new Bun.Glob(`tasks/${task.id}*`).scanSync({
				cwd: root,
				onlyFiles: false,
			}),
		];
		expect(folder).toBeDefined();
		await symlink(HOSTILE, join(root, folder as string, "spec.md"));
		await symlink(HOSTILE, join(root, folder as string, "files"));
		for (const path of ["tasks.getSpec", "tasks.listAttachments"]) {
			const got = await call(o, "query", path, {
				project: "alpha",
				id: task.id,
			});
			expectRefusal(got.error, "verified");
		}
	});
});
