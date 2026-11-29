/** The ceiling over a fleet layout: one test per way a manifest could widen it. */
import { describe, expect, test } from "bun:test";
import type { HarnessManifest } from "../src/harness.ts";
import {
	builtinHarnessRegistry,
	fleetLayoutVersion,
	fleetLayoutViolations,
	fleetPatternMatches,
} from "../src/harness-registry.ts";

type Fleet = HarnessManifest["fleet"];

const layout = (cli: "claude" | "codex"): Fleet =>
	structuredClone(builtinHarnessRegistry().byFleetCli(cli).fleet);

const after = (cli: "claude" | "codex", change: (f: Fleet) => void) => {
	const fleet = layout(cli);
	change(fleet);
	return fleetLayoutViolations(fleet).join("; ");
};

test("the shipped layouts are within the ceiling", () => {
	expect(fleetLayoutViolations(layout("claude"))).toEqual([]);
	expect(fleetLayoutViolations(layout("codex"))).toEqual([]);
});

describe("a layout may not", () => {
	test("share anything but a login file", () => {
		for (const path of ["settings.json", ".claude.json", "history.jsonl"]) {
			expect(
				after("claude", (f) => f.shared.push({ path, required: false })),
			).toContain("only a login file may be shared");
		}
	});

	test("tolerate other names beside the login", () => {
		for (const path of ["notes", "mcp-refresh-x.lock", ".credentials.json.d"]) {
			expect(
				after("claude", (f) => f.locks.push({ path, kind: "empty-dir" })),
			).toContain("not a lock this CLI's login needs");
		}
	});

	test("let a lock directory become a place for a file", () => {
		expect(
			after("claude", (f) => {
				f.locks = [{ path: ".storage-write.lock", kind: "note" }];
			}),
		).toContain("not a lock this CLI's login needs");
	});

	test.each([
		"settings.json",
		"settings.local.json",
		"CLAUDE.md",
		"agents",
		"commands",
		"hooks",
		"output-styles",
		"plugins",
		"rules",
		"skills",
	])("leave claude's %s off the read-only list", (path) => {
		expect(
			after("claude", (f) => {
				f.readOnly = f.readOnly.filter((e) => e.path !== path);
			}),
		).toContain(`fleet.readOnly must list ${path}`);
	});

	test.each([
		"config.toml",
		"hooks.json",
		"AGENTS.md",
		"AGENTS.override.md",
		".env",
		"environments.toml",
		"instructions.md",
		"managed_config.toml",
		"plugins",
		"prompts",
		"rules",
		"skills",
		"agents",
	])("leave codex's %s off the read-only list", (path) => {
		expect(
			after("codex", (f) => {
				f.readOnly = f.readOnly.filter((e) => e.path !== path);
			}),
		).toContain(`fleet.readOnly must list ${path}`);
	});

	test("seed instructions or memory from the template", () => {
		for (const path of ["history.jsonl", "memories", "sessions"]) {
			expect(
				after("codex", (f) =>
					f.perRun.push({ path, kind: "dir", from: "template" }),
				),
			).toContain("may not start from the template");
		}
	});

	test("rebuild a file mfw has no allow-list for", () => {
		expect(
			after("claude", (f) =>
				f.perRun.push({ path: "x.json", kind: "file", from: "rebuild" }),
			),
		).toContain("mfw cannot rebuild it");
	});

	test("nest anything but a template copy", () => {
		expect(
			after("claude", (f) =>
				f.perRun.push({ path: "hooks/x", kind: "dir", from: "empty" }),
			),
		).toContain("only a template copy sits below an entry");
	});

	test("hide a protected name behind a pattern", () => {
		for (const path of ["*", "*.json", "set*", "proj*"]) {
			expect(
				after("claude", (f) =>
					f.perRun.push({ path, kind: "file", from: "empty" }),
				),
			).toContain("the pattern covers");
		}
	});

	test("give one path two rules", () => {
		expect(
			after("claude", (f) =>
				f.perRun.push({ path: "skills", kind: "dir", from: "empty" }),
			),
		).toContain("listed twice");
	});

	test("move the login, the databases or the transcripts", () => {
		expect(
			after("claude", (f) => {
				f.login = { mode: "lent-file" };
			}),
		).toContain("fleet.login must be");
		expect(
			after("codex", (f) => {
				delete f.stateDir;
			}),
		).toContain("fleet.stateDir");
		expect(
			after("claude", (f) => {
				f.transcriptDir = "sessions";
			}),
		).toContain("fleet.transcriptDir must be projects");
	});

	test("keep more across launches than resume needs", () => {
		expect(after("codex", (f) => f.keep.push("memories"))).toContain(
			"may not be kept",
		);
	});

	test.each([
		["claude", ".claude"],
		["claude", ".claude.json"],
		["codex", ".codex"],
	] as const)("%s drop %s from the forbidden list", (cli, path) => {
		expect(
			after(cli, (f) => {
				f.forbidden = f.forbidden.filter((p) => p !== path);
			}),
		).toContain(`fleet.forbidden must list ${path}`);
	});

	test("list paths with no fleet dir", () => {
		expect(
			after("claude", (f) => {
				delete f.cli;
			}),
		).toContain("paths need a fleet dir");
	});
});

test("a pattern's star stays within one name, and a dot is a dot", () => {
	expect(fleetPatternMatches(".claude.json.*", ".claude.json.tmp.1")).toBe(
		true,
	);
	expect(fleetPatternMatches(".claude.json.*", "xclaudexjsonx1")).toBe(false);
	expect(fleetPatternMatches("a*", "a/b")).toBe(false);
	expect(fleetPatternMatches("mcp-refresh-*.lock", "mcp-refresh-x.lock")).toBe(
		true,
	);
});

describe("the layout version", () => {
	test("is derived from the whole layout, so no change can keep it", () => {
		const base = fleetLayoutVersion(layout("codex"));
		expect(base).toMatch(/^[0-9a-f]{12}$/);
		expect(fleetLayoutVersion(layout("codex"))).toBe(base);
		const changes: ((f: Fleet) => void)[] = [
			(f) => f.readOnly.pop(),
			(f) => f.perRun.pop(),
			(f) => f.shared.pop(),
			(f) => f.keep.pop(),
			(f) => f.forbidden.push(".other"),
			(f) => {
				(f.readOnly[0] as { placeholder?: string }).placeholder = "x";
			},
			(f) => {
				f.observedWith = "9.9.9";
			},
		];
		const seen = new Set([base]);
		for (const change of changes) {
			const fleet = layout("codex");
			change(fleet);
			seen.add(fleetLayoutVersion(fleet));
		}
		expect(seen.size).toBe(changes.length + 1);
	});

	test("does not depend on the order of an object's keys", () => {
		const fleet = layout("claude");
		const reordered = Object.fromEntries(
			Object.entries(fleet).reverse(),
		) as Fleet;
		expect(fleetLayoutVersion(reordered)).toBe(fleetLayoutVersion(fleet));
	});
});

test("codex covers agent roles, the organisation cache and profile files", () => {
	const codex = layout("codex");
	expect(codex.readOnly.map((e) => e.path)).toContain("agents");
	const perRun = codex.perRun.map((e) => e.path);
	expect(perRun).toContain("cloud-config-bundle-cache.json");
	expect(perRun.some((p) => fleetPatternMatches(p, "work.config.toml"))).toBe(
		true,
	);
});
