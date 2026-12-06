/**
 * The raw image route of the Docs reader answers a refusal of the guard in
 * mfw's own sentence, which says why and what to do: never "outside" for a path
 * that does not leave, and never a bare server error. The route's own handler
 * is called, with a signed-in session over a throwaway auth store and a real
 * Docs service over a throwaway folder; nothing listens anywhere.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthService } from "@mfw/daemon/auth/service";
import { DocsService } from "@mfw/daemon/docs";
import { silentLogger } from "@mfw/daemon/log";
import type { Orchestrator } from "@mfw/daemon/services";
import { Route } from "../routes/api/docs.$project.$sourceId.$";
import { REQUEST_KEY_HEADER, setServerAuth } from "./auth-guard";
import { setStartup } from "./orchestrator";
import { startUp } from "./startup";

const ORIGIN = "http://localhost:47811";
const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const done of cleanups.splice(0).reverse()) done();
});

async function served() {
	const dir = mkdtempSync(join(tmpdir(), "mfw-docs-image-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	mkdirSync(join(dir, "repo", "docs"), { recursive: true });
	symlinkSync("round.png", join(dir, "repo", "docs", "round.png"));
	symlinkSync("../../away.png", join(dir, "repo", "docs", "away.png"));
	const docs = new DocsService({
		repoRoot: join(dir, "repo"),
		boardDir: join(dir, "repo", "board"),
		stateDir: join(dir, "repo", ".mfw"),
		taskKey: "TK",
		log: silentLogger(),
		configured: async () => [{ id: "d", label: "Docs", path: "docs" }],
		save: async () => {},
	});
	const before = setStartup(
		startUp(async () => ({ get: () => ({ docs }) }) as unknown as Orchestrator),
	);
	cleanups.push(() => {
		setStartup(before);
	});
	const auth = await AuthService.open(join(dir, "auth.db"), {
		passwordCheckIntervalMs: 0,
	});
	setServerAuth(auth);
	cleanups.push(() => {
		setServerAuth(null);
		auth.close();
	});
	const session = await auth.setup(
		(await auth.beginFirstRun()) as string,
		"correct horse battery",
	);
	const handler = (
		Route.options as unknown as {
			server: {
				handlers: {
					GET(input: {
						params: Record<string, string>;
						request: Request;
					}): Promise<Response>;
				};
			};
		}
	).server.handlers.GET;
	const get = async (name: string) => {
		const answer = await handler({
			params: { project: "p", sourceId: "d", _splat: name },
			request: new Request(`${ORIGIN}/api/docs/p/d/${name}`, {
				headers: {
					host: "localhost:47811",
					cookie: `mfw_session=${session.token}`,
					[REQUEST_KEY_HEADER]: session.requestKey,
				},
			}),
		});
		return { status: answer.status, said: await answer.text() };
	};
	return { dir, get };
}

describe("the docs image route", () => {
	test("says a refusal in its own words, with no path of the host's", async () => {
		const app = await served();
		const round = await app.get("round.png");
		expect(round.status).toBe(403);
		expect(round.said).toStartWith("mfw will not use");
		expect(round.said).toContain("go round in a loop");
		expect(round.said).toContain("Fix: ");
		expect(round.said).not.toContain(app.dir);
		expect(await app.get("away.png")).toEqual({
			status: 403,
			said: "outside the source",
		});
	});
});
