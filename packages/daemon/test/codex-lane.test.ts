import { describe, expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	CodexLane,
	type CodexLoginOutput,
	codexConcurrencyLimit,
	codexHomeOf,
	codexSlotResourceId,
	parseCodexLoginStatus,
} from "../src/codex-lane.ts";
import { writeCodexLoginKind } from "../src/containment/fleet-config.ts";
import type { HostSlotLedger } from "../src/host-service.ts";

const out = (stdout: string, exitCode = 0, stderr = ""): CodexLoginOutput => ({
	exitCode,
	stdout,
	stderr,
});

describe("parseCodexLoginStatus", () => {
	test("reads the mode from either stream", () => {
		expect(parseCodexLoginStatus(out("Logged in using ChatGPT\n"))).toBe(
			"chatgpt",
		);
		expect(parseCodexLoginStatus(out("", 0, "Logged in using ChatGPT\n"))).toBe(
			"chatgpt",
		);
		expect(
			parseCodexLoginStatus(out("Logged in using an API key - sk-***abcd\n")),
		).toBe("api-key");
		expect(parseCodexLoginStatus(out("Not logged in\n", 1))).toBe("none");
		expect(parseCodexLoginStatus(out("something new"))).toBe("unknown");
	});

	test("limits: one run unless the login is an API key", () => {
		expect(codexConcurrencyLimit("chatgpt")).toBe(1);
		expect(codexConcurrencyLimit("none")).toBe(1);
		expect(codexConcurrencyLimit("unknown")).toBe(1);
		expect(codexConcurrencyLimit("api-key")).toBeNull();
	});
});

describe("codex home", () => {
	test("is the fleet login dir", () => {
		expect(codexHomeOf("/mfw-home")).toBe("/mfw-home/agents/codex/login");
	});

	test("the slot id is stable, per home, and never a path", () => {
		const a = codexSlotResourceId("/fleet/a");
		expect(a).toBe(codexSlotResourceId("/fleet/a"));
		expect(a).not.toBe(codexSlotResourceId("/fleet/b"));
		expect(a).toMatch(/^codex\.[0-9a-f]{12}\.slots$/);
	});
});

function fakeLedger() {
	const defs: Record<string, unknown>[] = [];
	const ledger: HostSlotLedger = {
		readModel: () => ({ definitions: defs }) as never,
		putDefinition: async (d) => {
			const i = defs.findIndex((x) => x.id === d.id);
			if (i >= 0) defs[i] = d as never;
			else defs.push(d as never);
			return d;
		},
	};
	return { ledger, defs };
}

describe("CodexLane", () => {
	const withHome = async (
		script: (mfwHome: string) => Promise<void>,
	): Promise<void> => {
		const root = mkdtempSync(join(tmpdir(), "mfw-codex-lane-"));
		try {
			const mfwHome = join(root, "mfw");
			mkdirSync(join(mfwHome, "agents/codex/login"), { recursive: true });
			await script(mfwHome);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	};

	test("a ChatGPT login holds a one-slot resource for its login dir", () =>
		withHome(async (mfwHome) => {
			writeCodexLoginKind(mfwHome, "chatgpt");
			const { ledger, defs } = fakeLedger();
			const lane = new CodexLane({ ledger, mfwHome });
			expect(await lane.requirement()).toEqual({
				scope: "host",
				id: codexSlotResourceId(codexHomeOf(mfwHome)),
				amount: 1,
			});
			expect(defs).toHaveLength(1);
			expect(defs[0]).toMatchObject({ capacity: 1n, accounting: "slot" });
			// Idempotent: a second call rewrites nothing.
			await lane.requirement();
			expect(defs).toHaveLength(1);
		}));

	/** The login file `agents login` asked about, with made-up content. */
	const storedLogin = (mfwHome: string, content = "made-up\n") => {
		const path = join(mfwHome, "agents/codex/login/auth.json");
		writeFileSync(path, content, { mode: 0o600 });
		return path;
	};

	test("an API key login lifts the limit", () =>
		withHome(async (mfwHome) => {
			storedLogin(mfwHome);
			writeCodexLoginKind(mfwHome, "api-key");
			const { ledger, defs } = fakeLedger();
			expect(await new CodexLane({ ledger, mfwHome }).requirement()).toBeNull();
			expect(defs).toHaveLength(0);
		}));

	test("'API key' is believed only for the very file it was seen on", () =>
		withHome(async (mfwHome) => {
			const { ledger } = fakeLedger();
			const lane = new CodexLane({ ledger, mfwHome });
			const path = storedLogin(mfwHome);
			writeCodexLoginKind(mfwHome, "api-key");
			expect(lane.authMode()).toBe("api-key");
			// Moved in by `agents migrate`, put there by hand, or by a sign-in that
			// was killed before it wrote the record: a different file.
			renameSync(path, `${path}.old`);
			storedLogin(mfwHome, "another\n");
			expect(lane.authMode()).toBe("unknown");
			expect(await lane.requirement()).not.toBeNull();
			rmSync(path);
			expect(lane.authMode()).toBe("unknown");
		}));

	test("an 'API key' record made with no login file lifts nothing", () =>
		withHome(async (mfwHome) => {
			writeCodexLoginKind(mfwHome, "api-key");
			storedLogin(mfwHome);
			const { ledger } = fakeLedger();
			expect(new CodexLane({ ledger, mfwHome }).authMode()).toBe("unknown");
		}));

	test("with no record of the login the limit stays at 1", () =>
		withHome(async (mfwHome) => {
			const { ledger } = fakeLedger();
			const lane = new CodexLane({ ledger, mfwHome });
			expect(lane.authMode()).toBe("unknown");
			expect(await lane.requirement()).not.toBeNull();
		}));

	test("what a run can write decides nothing, and a planted link is not followed", () =>
		withHome(async (mfwHome) => {
			writeCodexLoginKind(mfwHome, "chatgpt");
			const outside = join(mfwHome, "outside");
			writeFileSync(outside, "Logged in using an API key\n");
			symlinkSync(outside, join(mfwHome, "agents/codex/login/auth.json"));
			const { ledger } = fakeLedger();
			const lane = new CodexLane({ ledger, mfwHome });
			expect(lane.authMode()).toBe("chatgpt");
			expect(await lane.requirement()).not.toBeNull();
			expect(readFileSync(outside, "utf8")).toBe(
				"Logged in using an API key\n",
			);
		}));

	test("a disabled or wider definition is restored to one slot", () =>
		withHome(async (mfwHome) => {
			const { ledger, defs } = fakeLedger();
			defs.push({
				id: codexSlotResourceId(codexHomeOf(mfwHome)),
				capacity: 3n,
				enabled: true,
				draining: false,
				version: 4n,
			});
			await new CodexLane({ ledger, mfwHome }).requirement();
			expect(defs[0]).toMatchObject({ capacity: 1n, version: 4n });
		}));
});
