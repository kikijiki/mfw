#!/usr/bin/env bun
/**
 * `bun run screenshots:ci --chrome PATH`: the whole screenshot tool as one
 * check. The tool has three section lists on three seeds (the app's, the
 * desk's, the conversation's), the desk's run in three parts; this runs all of
 * them against the built app and fails on any problem AND on any skipped
 * section, so a check that quietly did not run is a failure. `--shuffle N` captures each list in the order N makes;
 * every section is independent, so any order passes.
 *
 * Build first: `cd apps/start && MFW_BASE_PATH=/ bun run build`.
 * See tools/screenshots/README.md.
 */

import { existsSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");

const SUITES: Record<string, Record<string, string>> = {
	app: {},
	"desk-plan": { MFW_SHOTS_DESK: "1", MFW_SHOTS_DESK_PART: "plan" },
	"desk-screens": { MFW_SHOTS_DESK: "1", MFW_SHOTS_DESK_PART: "screens" },
	"desk-peeks": { MFW_SHOTS_DESK: "1", MFW_SHOTS_DESK_PART: "peeks" },
	chat: { MFW_SHOTS_CHAT: "1" },
};

const USAGE = `bun run screenshots:ci --chrome PATH [--shuffle N] [--suite app|desk-plan|desk-screens|desk-peeks|chat] [--out DIR]`;

function args(argv: string[]): Map<string, string> {
	const out = new Map<string, string>();
	for (let i = 0; i < argv.length; i += 2) {
		const flag = argv[i] ?? "";
		const value = argv[i + 1];
		if (!/^--(chrome|shuffle|suite|out)$/.test(flag) || value === undefined)
			throw new Error(USAGE);
		out.set(flag.slice(2), value);
	}
	return out;
}

async function main(): Promise<number> {
	const opts = args(process.argv.slice(2));
	const chrome = opts.get("chrome");
	if (!chrome) throw new Error(USAGE);
	if (!existsSync(join(ROOT, "apps/start/.output/server/index.mjs")))
		throw new Error(
			"build the app first: cd apps/start && MFW_BASE_PATH=/ bun run build",
		);
	const only = opts.get("suite");
	if (only !== undefined && !(only in SUITES)) throw new Error(USAGE);
	const shuffle = opts.get("shuffle");
	const outDir = resolve(opts.get("out") ?? join(ROOT, ".work/shots-ci"));
	const report: string[] = [];
	let failed = false;
	for (const [name, env] of Object.entries(SUITES)) {
		if (only !== undefined && name !== only) continue;
		const out = join(outDir, name);
		// A stale index must not stand in for this run's.
		rmSync(join(out, "index.json"), { force: true });
		const started = Date.now();
		const child = Bun.spawn(
			[
				"bun",
				join(ROOT, "tools/screenshots.ts"),
				"--chrome",
				chrome,
				"--theme",
				"light",
				"--sizes",
				"1440x900",
				"--scale",
				"1",
				"--out",
				out,
				...(shuffle === undefined ? [] : ["--shuffle", shuffle]),
			],
			{
				cwd: ROOT,
				stdio: ["inherit", "inherit", "inherit"],
				env: {
					...process.env,
					MFW_SHOTS_DESK: "",
					MFW_SHOTS_CHAT: "",
					MFW_SHOTS_DESKS: "",
					MFW_SHOTS_DESK_PART: "",
					MFW_SHOTS_BUILT: "1",
					MFW_UI_SCAFFOLD: "1",
					...env,
				},
			},
		);
		const code = await child.exited;
		const index = join(out, "index.json");
		const manifest = existsSync(index)
			? (JSON.parse(readFileSync(index, "utf8")) as {
					screenshots: unknown[];
					skipped: { name: string; reason: string }[];
				})
			: null;
		const ok = code === 0 && manifest !== null && manifest.skipped.length === 0;
		failed ||= !ok;
		report.push(
			`${ok ? "PASS" : "FAIL"} ${name}: exit ${code}, ${manifest?.screenshots.length ?? 0} captured, ${manifest?.skipped.length ?? "?"} skipped, ${Math.round((Date.now() - started) / 1000)} s`,
		);
		for (const s of manifest?.skipped ?? [])
			report.push(`  skipped ${s.name}: ${s.reason}`);
	}
	console.log(
		`\nscreenshots:ci (${shuffle === undefined ? "listed order" : `shuffle ${shuffle}`})\n${report.join("\n")}`,
	);
	return failed ? 1 : 0;
}

process.exit(
	await main().catch((e) => {
		console.error(e instanceof Error ? e.message : String(e));
		return 2;
	}),
);
