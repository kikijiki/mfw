/**
 * No page shows a direction override or a zero-width character that came from
 * data, in a real browser on the built app. Without this, `report <U+202E>
 * gnp.exe` reads as `report exe.png` on the screen where it is judged.
 *
 * A desk is seeded with such characters in every text a page prints: task
 * titles, labels and criteria, run labels, an ADR and a document (title, file
 * name), a branch, a commit subject, a file name, an escalation, a trigger.
 * Then every old page is opened, with the old views on (`MFW_UI_SCAFFOLD=1`),
 * and the whole DOM is read: text, every attribute, form values and the tab
 * title. Each page must also show the seeded words, so a page that rendered
 * nothing does not pass.
 *
 * Not covered: the contents of files and diffs (shown byte for byte), and
 * tooltips that only exist while hovered.
 *
 *   MFW_BASE_PATH=/ bun run build   (in apps/start)
 *   bun run tools/bidi-sweep-check.ts --chrome PATH [--out DIR]
 *
 * Everything runs in a throwaway home.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { openProjectDb } from "../packages/db/src/client.ts";
import { appendEvent } from "../packages/db/src/eventlog.ts";
import { ulid } from "../packages/db/src/ids.ts";
import { runs, sessions } from "../packages/db/src/schema.ts";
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
	console.error("usage: bun run tools/bidi-sweep-check.ts --chrome PATH");
	process.exit(2);
}
const ROOT = resolve(import.meta.dir, "..");
const out = resolve(arg("out") ?? join(ROOT, ".work", "bidi-sweep"));
mkdirSync(out, { recursive: true });
const work = mkdtempSync(join(ROOT, ".work", "bidi-sweep-run-"));
const home = join(work, "mfw-home");
mkdirSync(home, { recursive: true });

const which = (cmd: string) => {
	const path = Bun.which(cmd);
	return path ? dirname(path) : "";
};

/** Override, both isolates, zero width and the byte order mark, around words. */
const HOSTILE = "\u202Egnp.exe\u2066\u2067\u2068\u2069\u200B\u200D\uFEFF";
const evil = (word: string) => `${word} ${HOSTILE} end`;

const server = await startDevServer({
	appDir: join(ROOT, "apps", "start"),
	port: await freePort(),
	built: true,
	logFile: join(work, "server.log"),
	env: {
		MFW_HOME: home,
		HOME: work,
		TZ: "UTC",
		MFW_UI_SCAFFOLD: "1",
		PATH: ["bun", "git", "bwrap", "flock"].map(which).filter(Boolean).join(":"),
	},
});
const browser = new ChromeBrowser();
const NAME = "sweep";
const repo = join(work, NAME);

const git = (cwd: string, ...args: string[]) => {
	const r = spawnSync(
		"git",
		[
			"-C",
			cwd,
			"-c",
			`user.name=${evil("author")}`,
			"-c",
			"user.email=t@t.invalid",
			...args,
		],
		{ encoding: "utf8" },
	);
	if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
	return r.stdout.trim();
};

async function seed() {
	mkdirSync(join(repo, "docs"), { recursive: true });
	git(repo, "init", "-q", "-b", "main");
	writeFileSync(join(repo, "README.md"), "x\n");
	writeFileSync(join(repo, "docs", "guide.md"), `# ${evil("guide")}\n\nbody\n`);
	writeFileSync(join(repo, "docs", `${evil("notes")}.md`), "# notes\n");
	writeFileSync(join(repo, `${evil("file")}.txt`), "x\n");
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", evil("subject"));
	await trpc(server.base, "system.addProject", {
		name: NAME,
		root: repo,
		integrationBranch: "main",
		template: "mfw-default",
		schedulerAutostart: false,
		maxConcurrent: 1,
	});
	const create = (title: string, status: string, extra: object = {}) =>
		trpc<{ id: string }>(server.base, "tasks.create", {
			project: NAME,
			title,
			body: "A body.",
			status,
			labels: [evil("label")],
			criteria: [{ text: evil("criterion"), checked: false }],
			...extra,
		});
	const suggested = await trpc<{ id: string }[]>(
		server.base,
		"docs.suggestions",
		{ project: NAME },
		"query",
	);
	if (suggested.length > 0)
		await trpc(server.base, "docs.adopt", {
			project: NAME,
			ids: suggested.map((d) => d.id),
		});
	const parent = await create(evil("epic"), "backlog", { type: "epic" });
	const review = await create(evil("reviewed"), "review");
	const ready = await create(evil("waiting"), "ready", {
		dependsOn: [review.id],
	});
	const blocked = await create(evil("stuck"), "blocked");
	await trpc(server.base, "adrs.create", {
		project: NAME,
		title: evil("decision"),
		body: "Body.",
	});

	const branch = `mfw/${evil("branch").replaceAll(" ", "-")}`;
	const tree = join(work, "tree");
	const base = git(repo, "rev-parse", "refs/heads/main");
	git(repo, "worktree", "add", "-q", "-b", branch, tree, "main");
	writeFileSync(join(tree, `${evil("changed")}.txt`), "changed\n");
	git(tree, "add", ".");
	git(tree, "commit", "-q", "-m", evil("worksubject"));
	const tip = git(tree, "rev-parse", "HEAD");

	const handle = await openProjectDb(join(repo, ".mfw"));
	const runId = ulid();
	const loneRun = ulid();
	await handle.withTx(async (tx) => {
		await tx.insert(runs).values({
			id: runId,
			kind: "task",
			taskId: review.id,
			label: evil("report"),
			model: "sonnet",
			cwd: repo,
			state: "completed",
			branch,
			baseSha: base,
			integrationBranch: "main",
			workspacePath: tree,
			verifiedSha: tip,
			startedAt: new Date(Date.now() - 60_000),
			finishedAt: new Date(),
		});
		// A run with no task is titled by its own label.
		await tx.insert(runs).values({
			id: loneRun,
			kind: "task",
			label: evil("report"),
			model: "sonnet",
			cwd: repo,
			state: "completed",
			startedAt: new Date(Date.now() - 30_000),
			finishedAt: new Date(),
		});
		await tx.insert(sessions).values({
			id: ulid(),
			source: "blocked",
			sourceKey: blocked.id,
			taskId: blocked.id,
			title: evil("escalation"),
			context: "context",
			createdAt: new Date(),
		});
		await appendEvent(tx, {
			type: "task.status_changed",
			taskId: blocked.id,
			payload: {
				from: "ready",
				to: "blocked",
				actor: "brain",
				reason: evil("reason"),
			},
		});
	});
	return { parent, review, ready, blocked, runId, loneRun, branch };
}

interface Leak {
	where: string;
	text: string;
}

/** Every character of the kind, wherever the page holds text. */
const SCAN = `(() => {
	const bad = /[\\u061C\\u200B-\\u200F\\u202A-\\u202E\\u2060-\\u2064\\u2066-\\u2069\\uFEFF]/;
	const found = [];
	const show = (s) => s.replace(new RegExp(bad.source, 'g'), (c) => '<U+' + c.charCodeAt(0).toString(16).toUpperCase() + '>').slice(0, 90);
	const add = (where, text) => found.push({ where, text: show(text) });
	const path = (el) => {
		const parts = [];
		for (let e = el; e && e !== document.documentElement && parts.length < 4; e = e.parentElement)
			parts.unshift(e.tagName.toLowerCase() + (e.dataset.testid ? '[' + e.dataset.testid + ']' : '') + (e.className && typeof e.className === 'string' ? '.' + e.className.split(' ')[0] : ''));
		return parts.join(' > ');
	};
	if (bad.test(document.title)) add('document.title', document.title);
	for (const el of document.querySelectorAll('*')) {
		if (el.tagName === 'SCRIPT' || el.tagName === 'STYLE') continue;
		for (const a of el.attributes)
			if (bad.test(a.value)) add(path(el) + ' @' + a.name, a.value);
		if ('value' in el && typeof el.value === 'string' && bad.test(el.value))
			add(path(el) + ' .value', el.value);
		for (const n of el.childNodes)
			if (n.nodeType === 3 && bad.test(n.textContent)) add(path(el), n.textContent);
	}
	return found;
})()`;

let failed = 0;
let pages = 0;
try {
	const s = await seed();
	await browser.launch({
		binary: chrome,
		env: { TZ: "UTC", LANG: "en_US.UTF-8" },
	});
	await browser.setViewport(1440, 900, 1);
	await browser.goto(`${server.base}/login`);
	const signedIn = await browser.eval<number>(browserSignInScript(server.base));
	if (signedIn !== 200) throw new Error(`sign-in failed: ${signedIn}`);

	const p = `/p/${NAME}`;
	const old = `/_scaffold${p}`;
	const q = encodeURIComponent;
	/** [name, path, a seeded word the page must show]. */
	const PAGES: [string, string, string | null][] = [
		["run", `${p}/runs/${s.runId}`, "reviewed"],
		["node-run", `${p}/n/run:${s.runId}`, "reviewed"],
		["run-by-label", `${p}/runs/${s.loneRun}`, "report"],
		["node-run-by-label", `${p}/n/run:${s.loneRun}`, "report"],
		["node-task", `${p}/n/task:${s.review.id}`, "reviewed"],
		["node-brain", `${p}/n/brain`, null],
		["review", `${p}/review/${s.review.id}`, "reviewed"],
		["compare", `${p}/compare/${s.review.id}`, null],
		["board", `${old}/board`, "reviewed"],
		["board-dock", `${old}/board?node=${q(`task:${s.review.id}`)}`, "reviewed"],
		["timeline", `${old}/flow`, "reviewed"],
		["timeline-run", `${old}/flow?node=${q(`run:${s.runId}`)}`, "reviewed"],
		["task-story", `${old}/tasks/${s.blocked.id}`, "stuck"],
		["task-editor", `${old}/tasks/${s.ready.id}?tab=definition`, "waiting"],
		["task-changes", `${old}/tasks/${s.review.id}?tab=changes`, "reviewed"],
		["docs", `${old}/docs`, "guide"],
		["docs-adr", `${old}/docs/adr/SWEEP-ADR-1`, "decision"],
		["docs-file", `${old}/docs/docs/guide.md`, "guide"],
		["repo-files", `${old}/repo/files`, "file"],
		["repo-branches", `${old}/repo/branches`, "branch"],
		["repo-commits", `${old}/repo/commits`, "subject"],
		["repo-worktrees", `${old}/repo/worktrees`, null],
		// Git's rules refuse a ref with these characters, so this page answers
		// with a refusal; its picker still names the branch.
		["repo-compare", `${old}/repo/compare/main...${q(s.branch)}`, "Compare"],
		["triggers", `${old}/triggers`, null],
		["desk-settings", `${p}/settings`, null],
		["settings", "/settings", null],
		["fleet", "/fleet", null],
		["home", "/", "escalation"],
		["desk-plan", `${p}`, null],
		["desk-since", `${p}/since`, null],
		["desk-task", `${p}/tasks/${s.review.id}`, "reviewed"],
	];
	const only = arg("only");
	for (const [name, path, word] of PAGES) {
		if (only && !only.split(",").includes(name)) continue;
		pages++;
		await browser.goto(`${server.base}${path}`);
		await browser.settle(900, 20_000);
		await Bun.sleep(700);
		const leaks = await browser.eval<Leak[]>(SCAN);
		const shows =
			word === null ||
			(await browser.eval<boolean>(
				`(document.body.innerText + [...document.querySelectorAll('input, textarea')].map((e) => e.value).join(' ')).includes(${JSON.stringify(word)})`,
			));
		await browser.screenshot(join(out, `${name}.png`));
		const ok = leaks.length === 0 && shows;
		console.log(
			`${ok ? "ok  " : "FAIL"} ${name}${shows ? "" : ` (never showed “${word}”)`}${leaks.length ? `: ${leaks.length} raw` : ""}`,
		);
		const seen = new Set<string>();
		for (const leak of leaks) {
			const line = `     ${leak.where} :: ${leak.text}`;
			if (!seen.has(leak.where) && seen.size < 14) console.log(line);
			seen.add(leak.where);
		}
		if (!ok) failed++;
		browser.takeIssues();
	}
} finally {
	await browser.close();
	await server.stop();
	rmSync(work, { recursive: true, force: true });
}
console.log(
	failed === 0
		? `bidi-sweep: ${pages} pages clean`
		: `bidi-sweep: ${failed} of ${pages} pages FAILED`,
);
process.exit(failed === 0 ? 0 : 1);
