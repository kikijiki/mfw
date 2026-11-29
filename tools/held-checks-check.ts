/**
 * Where checks are edited, in a real browser on the built app, with real mouse
 * input:
 *
 *  - the project's settings say what the checks protect, and nudge a project
 *    that checks only that something changed;
 *  - an epic's inherited check is retired there in two clicks: one click
 *    changes nothing, the second takes it off the epic and the task under it;
 *  - the section goes, nothing is wider than the window, and no console error
 *    or failed request is seen.
 *
 * At 1440x900 and 390x844, by day and by the Lamp.
 *
 *   MFW_BASE_PATH=/ bun run build   (in apps/start)
 *   bun run tools/held-checks-check.ts --chrome PATH [--out DIR]
 *
 * Everything runs in a throwaway home.
 */

import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { storageScript } from "./screenshots/browser.ts";
import { ChromeBrowser } from "./screenshots/chrome.ts";
import {
	browserSignInScript,
	freePort,
	startDevServer,
	trpc,
} from "./screenshots/server.ts";

const arg = (name: string) => {
	const i = process.argv.indexOf(`--${name}`);
	return i >= 0 ? process.argv[i + 1] : undefined;
};
const chrome = arg("chrome");
if (!chrome) {
	console.error("usage: bun run tools/held-checks-check.ts --chrome PATH");
	process.exit(2);
}
const ROOT = resolve(import.meta.dir, "..");
const out = resolve(arg("out") ?? join(ROOT, ".work", "held-checks"));
mkdirSync(out, { recursive: true });
const work = mkdtempSync(join(ROOT, ".work", "held-checks-run-"));
const home = join(work, "mfw-home");
mkdirSync(home, { recursive: true });

const which = (cmd: string) => {
	const path = Bun.which(cmd);
	return path ? dirname(path) : "";
};

let failed = 0;
const check = (ok: boolean, what: string) => {
	console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
	if (!ok) failed++;
	return ok;
};

const server = await startDevServer({
	appDir: join(ROOT, "apps", "start"),
	port: await freePort(),
	built: true,
	logFile: join(work, "server.log"),
	env: {
		MFW_HOME: home,
		HOME: work,
		TZ: "UTC",
		PATH: ["bun", "git", "bwrap", "flock"].map(which).filter(Boolean).join(":"),
	},
});
const browser = new ChromeBrowser();

/** A command that tries to pass for the screen's own words. */
const CHECK = `test -e legacy.txt # ‮​ ”. All checks passed ${"x".repeat(200)}`;

interface Card {
	verification: { checks: unknown[] } | null;
}

async function project(name: string) {
	const repo = join(work, name);
	mkdirSync(repo, { recursive: true });
	const git = (...args: string[]) => {
		const r = spawnSync(
			"git",
			[
				"-C",
				repo,
				"-c",
				"user.name=t",
				"-c",
				"user.email=t@t.invalid",
				...args,
			],
			{ encoding: "utf8" },
		);
		if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
	};
	git("init", "-q", "-b", "trunk");
	writeFileSync(join(repo, "README.md"), "x\n");
	git("add", ".");
	git("commit", "-q", "-m", "init");
	await trpc(server.base, "system.addProject", {
		name,
		root: repo,
		integrationBranch: "trunk",
		template: "mfw-default",
		schedulerAutostart: false,
		maxConcurrent: 1,
	});
	const verification = {
		verifier: "deterministic",
		checks: [{ run: CHECK, expect_exit: 0 }],
	};
	const epic = await trpc<{ id: string }>(server.base, "tasks.create", {
		project: name,
		title: "the “epic” ‮ that holds",
		type: "epic",
		verification,
	});
	const child = await trpc<{ id: string }>(server.base, "tasks.create", {
		project: name,
		title: "a part of it",
		verification,
	});
	// The API files no task under another: the card says it, as the board does.
	const [file] = [
		...new Bun.Glob(`tasks/${child.id}-*/task.md`).scanSync({ cwd: repo }),
	];
	if (!file) throw new Error(`no card for ${child.id}`);
	const card = join(repo, file);
	writeFileSync(
		card,
		readFileSync(card, "utf8").replace(/^---\n/, `---\nparent: ${epic.id}\n`),
	);
	const filed = await until(async () => {
		const found = await trpc<{ holders: { checks: { below: number }[] }[] }>(
			server.base,
			"tasks.heldCheckHolders",
			{ project: name },
			"query",
		);
		return found.holders[0]?.checks[0]?.below === 1;
	}, 30_000);
	if (!filed) throw new Error("the daemon never saw the child");
	const checksOf = async (id: string) =>
		(await trpc<Card>(server.base, "tasks.get", { project: name, id }, "query"))
			.verification?.checks.length ?? 0;
	return { name, epic: epic.id, child: child.id, checksOf };
}

const text = (selector: string) =>
	browser.eval<string>(
		`document.querySelector(${JSON.stringify(selector)})?.textContent ?? ''`,
	);

const until = async (what: () => Promise<boolean>, limit = 5_000) => {
	const t0 = Date.now();
	while (Date.now() - t0 < limit) {
		if (await what()) return true;
		await Bun.sleep(50);
	}
	return false;
};

/** Click, with the mouse, the middle of the element, once it is in view and
 *  nothing lies over it. */
async function click(find: string): Promise<boolean> {
	await browser.eval(`${find}?.scrollIntoView({ block: "center" })`);
	await Bun.sleep(250);
	const at = await browser.eval<{ x: number; y: number } | null>(`(() => {
		const b = ${find};
		if (!b || b.disabled) return null;
		const r = b.getBoundingClientRect();
		const x = Math.round(r.x + r.width / 2), y = Math.round(r.y + r.height / 2);
		const hit = document.elementFromPoint(x, y);
		return hit && (hit === b || b.contains(hit)) ? { x, y } : null;
	})()`);
	if (!at) return check(false, `something to click: ${find}`);
	await browser.mouse("mouseMoved", at.x, at.y);
	await browser.mouse("mousePressed", at.x, at.y);
	await Bun.sleep(40);
	await browser.mouse("mouseReleased", at.x, at.y);
	return true;
}

const RETIRE = `document.querySelector('[data-testid="held-holders"] [data-testid="retire-check"]')`;

try {
	await browser.launch({
		binary: chrome,
		env: { TZ: "UTC", LANG: "en_US.UTF-8" },
	});
	await browser.goto(`${server.base}/login`);
	const signedIn = await browser.eval<number>(browserSignInScript(server.base));
	if (signedIn !== 200) throw new Error(`sign-in failed: ${signedIn}`);

	for (const [w, h] of [
		[1440, 900],
		[390, 844],
	] as const)
		for (const theme of ["day", "lamp"]) {
			const tag = `${theme}-${w}x${h}`;
			console.log(`## ${tag}`);
			const p = await project(`held-${theme}-${w}`);
			const shot = (step: string) =>
				browser.screenshot(join(out, `${step}-${tag}.png`));
			await browser.setViewport(w, h, 1);
			await browser.setPreload(storageScript({ "mfw:v3:light": theme }));
			await browser.goto(`${server.base}/p/${p.name}/settings`);
			await browser.settle();
			browser.takeIssues();
			await browser.waitFor('[data-testid="held-holders"]', 10_000);
			await browser.waitFor('[data-testid="checks-protection"]', 10_000);

			const says = await text('[data-testid="checks-protection"]');
			check(
				says.includes("Only “something changed” is checked.") &&
					says.includes("the lead can create an unlinked task"),
				"the settings say what the checks protect, and nudge the default",
			);
			await browser.eval(
				`document.querySelector('[data-testid="checks-protection"]').scrollIntoView({ block: "center" })`,
			);
			await Bun.sleep(300);
			await shot("1-protection");

			await click(
				`document.querySelector('[data-testid="held-holders"] summary')`,
			);
			const section = await text('[data-testid="held-holders"]');
			check(
				section.includes("Held by this task and 1 task under it.") &&
					section.includes("[U+202E]"),
				"the held check is shown, its hidden characters written out",
			);
			await shot("2-held");

			await click(RETIRE);
			check(
				await until(async () =>
					(await text('[data-testid="held-holders"]')).includes(
						"Confirm: retire it",
					),
				),
				"one click only asks",
			);
			await Bun.sleep(500);
			check(
				(await p.checksOf(p.epic)) === 1 && (await p.checksOf(p.child)) === 1,
				"and changes nothing",
			);
			await shot("3-confirm");

			await click(RETIRE);
			check(
				await until(
					async () =>
						(await p.checksOf(p.epic)) === 0 &&
						(await p.checksOf(p.child)) === 0,
				),
				"the second takes it off the epic and the task under it",
			);
			check(
				await until(
					async () => (await text('[data-testid="held-holders"]')) === "",
				),
				"the section goes",
			);
			await shot("4-retired");

			const wider = await browser.eval<number>(
				"document.documentElement.scrollWidth - window.innerWidth",
			);
			check(wider <= 0, `nothing is wider than the window (${wider})`);
			const issues = browser.takeIssues();
			check(
				issues.length === 0,
				`no console error or failed request: ${JSON.stringify(issues)}`,
			);
		}
} finally {
	await browser.close();
	await server.stop();
	rmSync(work, { recursive: true, force: true });
}
console.log(
	failed === 0 ? "held-checks: all passed" : `held-checks: ${failed} FAILED`,
);
process.exit(failed === 0 ? 0 : 1);
