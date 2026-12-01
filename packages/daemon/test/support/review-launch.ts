/**
 * A review launched for real, in a process of its own: that process is the one
 * that holds the codex login, so a test can end it. Real launcher, probe, gate
 * and bwrap (support/caged-launch.ts); the codex it runs is the cage's stub.
 * usage: bun review-launch.ts <input.json>
 */
import { readFileSync } from "node:fs";
import { openProjectDb } from "@mfw/db/client";
import { runOneShotAgent } from "../../src/containment/oneshot-agent.ts";
import { type CageConfig, cagedSteps } from "./caged-launch.ts";

const input = JSON.parse(readFileSync(process.argv[2] as string, "utf8")) as {
	mfwHome: string;
	tree: string;
	projectRoot: string;
	stateDir: string;
	cage: CageConfig;
};
const { cage, ...where } = input;
const handle = await openProjectDb(where.stateDir);
const result = await runOneShotAgent({
	...where,
	db: handle.db,
	role: "reviewer",
	cli: "codex",
	argv: ["codex"],
	prompt: "review",
	timeoutMs: 80_000,
	maxOutputBytes: 1024 * 1024,
	steps: cagedSteps(cage),
});
handle.close();
console.log(JSON.stringify({ exitCode: result.exitCode }));
process.exit(0);
