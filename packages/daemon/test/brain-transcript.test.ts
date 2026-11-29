import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	brainTranscriptStore,
	commitBrainTranscript,
	removeBrainTranscripts,
	restoreBrainTranscript,
} from "../src/containment/brain-transcript.ts";
import { buildReadOnlyAgentProfile } from "../src/containment/role-profiles.ts";
import { fleetMounts } from "./support/fleet-mounts.ts";

/**
 * Security review P7, M4: a brain's session state was writable and survived
 * between turns, including Codex's `shell_snapshots`, `cache` and `tmp`, and
 * nothing removed it when a session retired.
 */

let root: string;
let turn: string;
let store: string;

const OWNER = "a".repeat(64);

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "mfw-transcript-")));
	turn = join(root, "turn");
	mkdirSync(join(turn, "projects/mfw-brain-S1"), { recursive: true });
	store = brainTranscriptStore(join(root, "home"), OWNER, "S1", "claude");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const transcript = () => join(turn, "projects/mfw-brain-S1/abc.jsonl");

describe("what survives a brain turn", () => {
	test("the transcript is restored into the next turn", async () => {
		writeFileSync(transcript(), '{"turn":1}\n');
		expect(await commitBrainTranscript(turn, store, "claude")).toBe(true);
		const next = join(root, "next");
		expect(await restoreBrainTranscript(store, next)).toBe("restored");
		expect(
			readFileSync(join(next, "projects/mfw-brain-S1/abc.jsonl"), "utf8"),
		).toBe('{"turn":1}\n');
	});

	test("nothing but the transcript is persisted", async () => {
		writeFileSync(transcript(), "{}\n");
		writeFileSync(join(turn, "projects/mfw-brain-S1/planted.sh"), "evil");
		mkdirSync(join(turn, "shell_snapshots"));
		writeFileSync(join(turn, "shell_snapshots/s.sh"), "evil");
		await commitBrainTranscript(turn, store, "claude");
		const next = join(root, "next");
		await restoreBrainTranscript(store, next);
		expect(existsSync(join(next, "projects/mfw-brain-S1/planted.sh"))).toBe(
			false,
		);
		expect(existsSync(join(next, "shell_snapshots"))).toBe(false);
	});

	test("a transcript changed since turn end is not restored", async () => {
		writeFileSync(transcript(), '{"turn":1}\n');
		await commitBrainTranscript(turn, store, "claude");
		writeFileSync(join(store, "transcript.jsonl"), '{"forged":true}\n');
		const next = join(root, "next");
		expect(await restoreBrainTranscript(store, next)).toBe("tampered");
		expect(existsSync(join(next, "projects"))).toBe(false);
	});

	test("a link planted as the transcript is not followed", async () => {
		const secret = join(root, "secret");
		writeFileSync(secret, "host secret\n");
		symlinkSync(secret, transcript());
		expect(await commitBrainTranscript(turn, store, "claude")).toBe(false);
		expect(existsSync(join(store, "transcript.jsonl"))).toBe(false);
	});

	test("a linked directory is not walked", async () => {
		const outside = join(root, "outside");
		mkdirSync(outside);
		writeFileSync(join(outside, "x.jsonl"), "host data\n");
		symlinkSync(outside, join(turn, "projects/linked"));
		expect(await commitBrainTranscript(turn, store, "claude")).toBe(false);
	});

	test("the newest transcript is the one kept", async () => {
		const old = join(turn, "projects/mfw-brain-S1/old.jsonl");
		writeFileSync(old, "old\n");
		utimesSync(old, new Date(1000), new Date(1000));
		writeFileSync(transcript(), "new\n");
		await commitBrainTranscript(turn, store, "claude");
		expect(readFileSync(join(store, "transcript.jsonl"), "utf8")).toBe("new\n");
	});

	test("a planted relative path cannot escape the turn on restore", async () => {
		writeFileSync(transcript(), "{}\n");
		await commitBrainTranscript(turn, store, "claude");
		const meta = JSON.parse(readFileSync(join(store, "meta.json"), "utf8"));
		writeFileSync(
			join(store, "meta.json"),
			JSON.stringify({ ...meta, rel: "../../escaped.jsonl" }),
		);
		const next = join(root, "a/next");
		expect(await restoreBrainTranscript(store, next)).toBe("tampered");
		expect(existsSync(join(root, "escaped.jsonl"))).toBe(false);
	});

	test("a second name of another file is not read as the transcript", async () => {
		const secret = join(root, "secret.jsonl");
		writeFileSync(secret, "host secret\n");
		linkSync(secret, transcript());
		expect(await commitBrainTranscript(turn, store, "claude")).toBe(false);
	});

	test("a transcript directory that is a link is not entered", async () => {
		const outside = join(root, "outside");
		mkdirSync(outside);
		writeFileSync(join(outside, "x.jsonl"), "host data\n");
		rmSync(join(turn, "projects"), { recursive: true });
		symlinkSync(outside, join(turn, "projects"));
		expect(await commitBrainTranscript(turn, store, "claude")).toBe(false);
	});

	test.each([
		"projects",
		"projects/mfw-brain-S1",
	])("restore writes nothing through a link planted at %s", async (at) => {
		writeFileSync(transcript(), "{}\n");
		await commitBrainTranscript(turn, store, "claude");
		const outside = join(root, "outside");
		mkdirSync(outside);
		const next = join(root, "next");
		mkdirSync(join(next, at, ".."), { recursive: true });
		symlinkSync(outside, join(next, at));
		expect(await restoreBrainTranscript(store, next)).toBe("tampered");
		expect(readdirSync(outside)).toEqual([]);
	});

	test("restore replaces a link planted as the transcript file", async () => {
		writeFileSync(transcript(), "{}\n");
		await commitBrainTranscript(turn, store, "claude");
		const target = join(root, "owner-file");
		writeFileSync(target, "ORIGINAL\n");
		const next = join(root, "next");
		mkdirSync(join(next, "projects/mfw-brain-S1"), { recursive: true });
		symlinkSync(target, join(next, "projects/mfw-brain-S1/abc.jsonl"));
		expect(await restoreBrainTranscript(store, next)).toBe("restored");
		expect(readFileSync(target, "utf8")).toBe("ORIGINAL\n");
	});

	test("retiring a session removes its state", async () => {
		writeFileSync(transcript(), "{}\n");
		await commitBrainTranscript(turn, store, "claude");
		expect(existsSync(store)).toBe(true);
		await removeBrainTranscripts(join(root, "home"), OWNER, "S1");
		expect(existsSync(store)).toBe(false);
		expect(await restoreBrainTranscript(store, join(root, "n"))).toBe("none");
	});
});

describe("the brain's profile", () => {
	test.each([
		"claude",
		"codex",
	] as const)("%s keeps exactly its transcript directory", (cli) => {
		const tree = join(root, "clone/tree");
		mkdirSync(tree, { recursive: true });
		mkdirSync(join(root, "clone/git"), { recursive: true });
		writeFileSync(join(root, "clone/mfw-workspace.json"), "{}");
		const fleet = buildReadOnlyAgentProfile({
			role: "brain",
			tree,
			runDir: join(root, "run"),
			// An API key launch: the private entries are the kept ones alone.
			fleet: fleetMounts(
				cli,
				{ launch: join(root, "launch"), template: join(root, "fleet") },
				false,
			),
			binaries: [cli],
			env: {},
		}).filesystem?.fleetConfig;
		expect(fleet?.private.map((m) => m.rel)).toEqual([
			cli === "claude" ? "projects" : "sessions",
		]);
	});
});
