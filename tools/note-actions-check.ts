/**
 * Every button of every kind of note, in a real browser with real mouse input,
 * against the built app. For each note kind (and each variant of the kinds that
 * have several) the page's `inbox.list` is answered with that one note, built
 * by the host's own card builder, and every one of its options is pressed:
 *
 *  - "open" must leave the plan for the screen the note is about, and that
 *    screen must be there (not "Nothing is here");
 *  - an answer must call exactly its procedure (the calls are recorded and
 *    answered here, so nothing is really run) and leave a receipt;
 *  - "What happens?" must open the explanations.
 *
 * A button that does nothing, a console error or an exception fails the check.
 *
 *   MFW_BASE_PATH=/ bun run build   (in apps/start)
 *   bun run check:notes [--chrome PATH] [--out DIR]
 *
 * Everything runs in a throwaway home.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { screenOfNote } from "../apps/start/src/desk/lead/noteActions.ts";
import { hrefOf } from "../apps/start/src/desk/shell/screen.ts";
import {
	collectHostNotes,
	type HostNote,
	type HostNoteKind,
} from "../packages/daemon/src/host-notes.ts";
import {
	ATTENTION_BY_KIND,
	HOST_NOTE_TITLES,
	type InboxItem,
	type InboxKind,
} from "../packages/daemon/src/inbox.ts";
import {
	type CardActionId,
	type CardFacts,
	type CardOption,
	describeCard,
} from "../packages/daemon/src/lead/cards.ts";
import { ChromeBrowser } from "./screenshots/chrome.ts";
import {
	browserSignInScript,
	freePort,
	startDevServer,
	trpc,
} from "./screenshots/server.ts";
import { serverPath } from "./screenshots/serverPath.ts";

const arg = (name: string) => {
	const i = process.argv.indexOf(`--${name}`);
	return i >= 0 ? process.argv[i + 1] : undefined;
};
const chrome =
	arg("chrome") ??
	Bun.which("google-chrome-stable") ??
	Bun.which("google-chrome");
if (!chrome) throw new Error("no Chrome: pass --chrome PATH");
const ROOT = resolve(import.meta.dir, "..");
const out = resolve(arg("out") ?? join(ROOT, ".work", "note-actions"));
mkdirSync(out, { recursive: true });
const work = mkdtempSync(join(ROOT, ".work", "note-actions-run-"));
const home = join(work, "mfw-home");
mkdirSync(home, { recursive: true });

/** The procedure each answer calls; a new option id fails to compile until it is named. */
const PROCEDURE: Record<Exclude<CardActionId, "open">, string> = {
	approve: "brain.resolveDecision",
	decline: "brain.resolveDecision",
	approve_run: "runs.respondApproval",
	decline_run: "runs.respondApproval",
	answer: "clarify.answer",
	retry_merge: "review.mergeJob.retry",
	send_to_ready: "review.mergeJob.sendToReady",
	abandon_merge: "review.mergeJob.abandon",
	reset_breaker: "brain.resetActBreaker",
	reset_circuit: "brain.resetCircuit",
	stop_remote: "runs.endRemoteUnconfirmed",
	confirm_gone: "runs.confirmRemoteGone",
	raise_cap: "budgets.resolvePause",
	continue_once: "budgets.resolvePause",
	stop_run: "budgets.resolvePause",
	dismiss: "inbox.dismiss",
	later: "inbox.dismiss",
};

// ---------------------------------------------------------------------------
// every kind of note, as the host builds it
// ---------------------------------------------------------------------------

interface Sample {
	name: string;
	item: InboxItem;
	/** Words the note must put on the page, beyond its title. */
	says?: string[];
}

const RUN = "01M891VE4BKFYWVPE6548N9MZD";

function sample(
	name: string,
	kind: InboxKind,
	over: Partial<InboxItem> = {},
	facts?: CardFacts,
): Sample {
	const base: InboxItem = {
		id: `${kind}:${name}`,
		project: "harbor",
		kind,
		severity: ATTENTION_BY_KIND[kind] === "act" ? "attention" : "info",
		attention: ATTENTION_BY_KIND[kind],
		title: "a note",
		detail: "what happened",
		ref: "brain",
		ts: 1000,
		...over,
	};
	return { name, item: { ...base, card: describeCard(base, facts) } };
}

const onTask = { taskId: "HAR-1", ref: "task:HAR-1" };
const onRun = { runId: RUN, ref: `run:${RUN}` };
const asked = {
	requestId: "req1",
	answer: { mode: "approve" as const, requestId: "req1" },
};

function hostSample(
	name: string,
	what: HostNoteKind,
	note: Partial<HostNote>,
): Sample {
	const full: HostNote = {
		what,
		subjects: ["s1"],
		target: null,
		sentence: "A sentence of mfw's own.",
		data: [{ label: "Pods", text: "pod-1", by: "record" }],
		...note,
	};
	return sample(
		name,
		"host_grant",
		{
			severity: ["pods", "runpod_cap", "remote_run"].includes(what)
				? "critical"
				: "attention",
			title: HOST_NOTE_TITLES[what],
			...(full.target ? { hostTarget: full.target } : {}),
			...(full.runId ? { runId: full.runId, ref: `run:${full.runId}` } : {}),
		},
		{ kind: "host_grant", note: full },
	);
}

const special: Sample[] = [
	hostSample("host-pods", "pods", { target: "runpod" }),
	hostSample("host-cap", "runpod_cap", { target: "runpod" }),
	hostSample("host-leases-project", "leases", { target: "desk-settings" }),
	hostSample("host-leases-machine", "leases", { target: "resources" }),
	hostSample("host-grants", "secret_grants", {}),
	hostSample("host-grants-file", "grants_file", {}),
	hostSample("host-file", "host_file", {}),
	hostSample("host-tokens", "tokens", { target: "settings" }),
	hostSample("host-database-set-aside", "set_aside_database", {}),
	hostSample("host-pod-deleted", "pod_deleted", { target: "runpod" }),
	...(["run", "shared"] as const).map((target) =>
		sample(
			`spending-pause-${target}`,
			"budget",
			{
				id: `pause-${target}`,
				attention: "act",
				severity: "attention",
				...(target === "run" ? onRun : {}),
			},
			{
				kind: "spend_pause",
				taskTitle: "A real task",
				pause: {
					id: `pause-${target}`,
					budgetId: "agent:claude-cli",
					key: "claude-cli",
					kind: "agent",
					scope: "project",
					unit: "usd",
					window: "day",
					windowStart: 1,
					resetsAt: 2_000_000_000_000,
					target,
					runId: target === "run" ? RUN : null,
					taskId: target === "run" ? "HAR-1" : null,
					cap: 10,
					at: 1,
					status: "open",
					figures: {
						used: 12,
						measured: 0,
						told: 12,
						beyond: 0,
						budgetUsed: 12,
						budgetLimit: 10,
						reportedTotal: 12,
						budgetBeyond: 0,
					},
					limits: { setting: 10, lowered: false, other: null },
					runIds: [RUN],
				},
			},
		),
	),
	sample(
		"lead-stuck-with-reason",
		"brain_stuck",
		{},
		{
			kind: "lead_stuck",
			failures: 3,
			waiting: 2,
			error: "the model endpoint refused the request",
		},
	),
	sample(
		"lead-paused-with-reason",
		"brain_breaker",
		{},
		{ kind: "lead_paused", reason: "too many refused actions in a row" },
	),
	hostSample("host-remote-unreachable", "remote_run", {
		target: "run",
		runId: RUN,
		remote: "unreachable",
	}),
	hostSample("host-remote-unconfirmed", "remote_run", {
		target: "run",
		runId: RUN,
		remote: "unconfirmed",
	}),
	sample(
		"trigger-rearm",
		"trigger_disarmed",
		{},
		{ kind: "trigger_rearm", ids: ["deploy", "nightly"] },
	),
	sample("env-allow", "brain_decision", asked, {
		kind: "held",
		call: {
			flavour: "env_allow",
			args: { commit: "5e1d0c4aabbccdd", source: "mise", files: [] },
		},
	}),
	sample("host-merge", "brain_decision", asked, {
		kind: "held",
		call: {
			flavour: "host_merge",
			args: { target: "main", paths: ["a.ts"], pathCount: 1, branch: "x" },
		},
	}),
	sample("lead-message-about-a-task", "brain_notice", onTask),
	...(["pick", "approval"] as const).map((decision) =>
		sample(
			`merge-waiting-on-your-${decision}`,
			"merge_parked",
			{ ...onTask, mergeJobId: 7 },
			{ kind: "decision_parked", decision },
		),
	),
	...(
		[
			["line", { wait: { at: "line" } }],
			["red", { wait: { at: "red", branch: "main" } }],
			["refused", { wait: { at: "backoff" }, refusal: "git" }],
		] as const
	).map(([name, facts]) =>
		sample(
			`your-pick-back-in-the-queue-${name}`,
			"merge_parked",
			{ ...onTask, mergeJobId: 7 },
			{ kind: "decision_parked", decision: "pick", ...facts },
		),
	),
	sample("host-merge-over-your-pick", "brain_decision", asked, {
		kind: "held",
		call: {
			flavour: "host_merge",
			args: { target: "main", paths: ["a.ts"], pathCount: 1, branch: "x" },
			choice: "pick",
		},
	}),
	sample("main-red-with-cause", "main_red", onTask),
	sample("main-red-no-cause", "main_red"),
	sample("a-kind-nobody-knows", "future_kind" as InboxKind, {
		attention: "act",
		severity: "attention",
	}),
];

/** Each kind the daemon has, with what its collector puts on the item. */
const SHAPE: Record<InboxKind, Partial<InboxItem>> = {
	egress_budget: onRun,
	main_red: onTask,
	merge_parked: { ...onTask, mergeJobId: 7, severity: "critical" },
	clarify: onRun,
	review: onTask,
	blocked: { ...onTask, severity: "critical" },
	trigger_disarmed: { defId: "nightly" },
	host_grant: {},
	trigger_failed: { defId: "nightly" },
	push_refused: { severity: "critical" },
	sweep_infra: onTask,
	verify_infra: onTask,
	admission: onTask,
	draft_failed: onTask,
	ownership_conflict: onTask,
	followups: onTask,
	needs_answer: { ...onRun, answer: { mode: "text" } },
	approval_pending: { ...onRun, ...asked },
	stalled: onRun,
	budget: {},
	auth_hold: {},
	brain_stuck: {},
	brain_notice: {},
	brain_decision: asked,
	brain_breaker: {},
	dependency_change: onTask,
	failed_run: onRun,
} as Record<InboxKind, Partial<InboxItem>>;

/** The note that the owner's pick or approval was ended, as the host's own
 *  collector words it from a recorded decision. */
async function endedDecision(kind: "pick" | "approval"): Promise<Sample> {
	const why = "someone else changed the project's checks";
	const [note] = await collectHostNotes({
		binding: { projectId: "harbor", root: join(work, "harbor") },
		leases: [],
		unownedPods: async () => [],
		ownerDecisions: async () => [
			{
				taskId: "HAR-1",
				kind,
				runId: RUN,
				groupId: null,
				ended: { why, at: 1000 },
			},
		],
	});
	if (note?.what !== "decision_ended")
		throw new Error("the host made no note of an ended decision");
	return {
		...hostSample(`host-decision-ended-${kind}`, note.what, note),
		says: ["The lead cannot split it", why],
	};
}
special.push(await endedDecision("pick"), await endedDecision("approval"));

const kinds = (Object.keys(ATTENTION_BY_KIND) as InboxKind[]).filter(
	(kind) => kind !== "host_grant",
);
const samples: Sample[] = [
	...kinds.map((kind) => {
		const made = sample(kind, kind, SHAPE[kind] ?? {});
		// Only an `act` note stands on the desk: one that is to be read is
		// drawn as an act note here, so that its own buttons are pressed too.
		return { ...made, item: { ...made.item, attention: "act" as const } };
	}),
	...special.map((s) => ({
		...s,
		item: { ...s.item, attention: "act" as const },
	})),
];

// ---------------------------------------------------------------------------
// the browser
// ---------------------------------------------------------------------------

let failed = 0;
let passed = 0;
const check = (ok: boolean, what: string) => {
	if (ok) passed++;
	else failed++;
	console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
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
		PATH: serverPath(join(work, "bin"), ["bun", "git", "bwrap", "flock", "sh"]),
	},
});
const b = new ChromeBrowser();

/** Answers `inbox.list` with the note under test, and records and answers its procedures. */
const FAKE_FETCH = `
	const real = window.fetch.bind(window);
	const answers = ${JSON.stringify(Object.values(PROCEDURE))};
	const replies = {
		"brain.resolveDecision": { status: "applied" },
		"clarify.answer": { continuation: { status: "started" } },
		"inbox.bringBack": { restored: true },
	};
	window.__calls = [];
	window.fetch = async (input, init) => {
		const url = new URL(typeof input === "string" ? input : input.url ?? String(input), location.origin);
		const at = url.pathname.indexOf("/api/trpc/");
		if (at < 0) return real(input, init);
		const paths = decodeURIComponent(url.pathname.slice(at + 10)).split(",");
		const batch = url.searchParams.has("batch");
		const reply = (data) => ({ result: { data: { json: data } } });
		const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
		if (paths.every((p) => answers.includes(p))) {
			window.__calls.push(...paths);
			const body = paths.map((p) => reply(replies[p] ?? { ok: true }));
			return json(batch ? body : body[0]);
		}
		const response = await real(input, init);
		const note = localStorage.getItem("note-under-test");
		if (!note || !paths.includes("inbox.list")) return response;
		const body = await response.json();
		const list = batch ? body : [body];
		const answered = list[paths.indexOf("inbox.list")].result.data.json;
		answered.items = [JSON.parse(note)];
		answered.counts = { total: 1, critical: 0, attention: 1 };
		return json(batch ? list : list[0]);
	};
`;

async function until(expression: string, ms = 10_000): Promise<boolean> {
	const t0 = Date.now();
	while (Date.now() - t0 < ms) {
		if (await b.eval<boolean>(expression).catch(() => false)) return true;
		await Bun.sleep(100);
	}
	return false;
}

/** The visible button or link in `scope` whose words are exactly `label`, pressed with the mouse. */
async function press(
	scope: string,
	label: string,
	// A raise's button goes on to say the amount the field holds.
	startsWith = false,
): Promise<boolean> {
	const find = `(() => {
		const el = [...document.querySelectorAll(${JSON.stringify(scope)})]
			.flatMap((root) => [...root.querySelectorAll("button, a")])
			.find((e) => ${startsWith ? "e.textContent.trim().startsWith" : "e.textContent.trim() === "}(${JSON.stringify(label)}) && e.getBoundingClientRect().width > 0 && !e.disabled);
		if (!el) return null;
		el.scrollIntoView({ block: "center" });
		const r = el.getBoundingClientRect();
		const x = r.left + r.width / 2, y = r.top + r.height / 2;
		const top = document.elementFromPoint(x, y);
		return top === el || el.contains(top) ? { x, y } : null;
	})()`;
	if (!(await until(`!!${find}`, 8_000))) return false;
	const at = await b.eval<{ x: number; y: number } | null>(find);
	if (!at) return false;
	await b.mouse("mouseMoved", at.x, at.y);
	await b.mouse("mousePressed", at.x, at.y);
	await b.mouse("mouseReleased", at.x, at.y);
	return true;
}

/** The plan with this one note on the desk, freshly loaded. */
async function show(item: InboxItem): Promise<boolean> {
	await b.eval(
		`(localStorage.setItem("note-under-test", ${JSON.stringify(JSON.stringify(item))}), sessionStorage.clear(), 1)`,
	);
	await b.goto(`${server.base}/p/harbor`);
	const title = item.card?.title ?? "";
	return until(
		`document.querySelector(".dk-note__title")?.textContent === ${JSON.stringify(title)}`,
	);
}

const placeNow = () => b.eval<string>("location.pathname + location.search");

try {
	const repo = join(work, "harbor");
	mkdirSync(repo, { recursive: true });
	const git = (...args: string[]) =>
		spawnSync("git", [
			"-C",
			repo,
			"-c",
			"user.name=t",
			"-c",
			"user.email=t@example.com",
			...args,
		]);
	git("init", "-q", "-b", "main");
	writeFileSync(join(repo, "README.md"), "x\n");
	git("add", ".");
	git("commit", "-q", "-m", "init");
	await trpc(server.base, "system.addProject", {
		name: "harbor",
		root: repo,
		integrationBranch: "main",
		template: "mfw-default",
		schedulerAutostart: false,
		maxConcurrent: 1,
	});

	// The notes about a task are about one that exists.
	const task = await trpc<{ id: string }>(server.base, "tasks.create", {
		project: "harbor",
		title: "A real task",
	});
	for (const s of samples) {
		if (s.item.taskId) s.item.taskId = task.id;
		if (s.item.ref.startsWith("task:")) s.item.ref = `task:${task.id}`;
	}

	await b.launch({ binary: chrome } as Parameters<typeof b.launch>[0]);
	await b.setViewport(1440, 900, 1);
	await b.goto(`${server.base}/login`);
	await b.eval(browserSignInScript(server.base));
	await b.addPreload(FAKE_FETCH);
	await b.goto(`${server.base}/p/harbor`);
	await b.settle(500, 15_000);
	b.takeIssues();

	for (const { name, item, says } of samples) {
		const options: CardOption[] = item.card?.options ?? [];
		const shown = await show(item);
		for (const words of says ?? [])
			check(
				shown &&
					(await b.eval<boolean>(
						`document.querySelector(".dk-note")?.textContent.includes(${JSON.stringify(words)}) === true`,
					)),
				`${name}: the note says "${words}"`,
			);
		if (!check(shown, `${name}: the note is on the desk`)) {
			console.log(
				await b.eval(`({
					path: location.pathname,
					fake: typeof window.__calls,
					seen: window.__seen ?? null,
					fetchIsFake: String(window.fetch).slice(0, 80),
					stored: !!localStorage.getItem("note-under-test"),
					asked: performance.getEntriesByType("resource").map((e) => e.name).filter((n) => n.includes("/api/trpc")).map((n) => n.slice(n.indexOf("/api/trpc") + 10, n.indexOf("/api/trpc") + 200)),
					text: document.body.innerText.slice(0, 600),
				})`),
				b.takeIssues(),
			);
			break;
		}
		check(
			(await press(".dk-note", "What happens?")) &&
				(await until(`!!document.querySelector(".dk-happens")`, 5_000)),
			`${name}: "What happens?" opens the explanations`,
		);
		for (const option of options) {
			if (!(await show(item))) {
				check(false, `${name} / ${option.id}: the note is back`);
				continue;
			}
			const what = `${name} / "${option.label}"`;
			if (option.id === "open") {
				const want = hrefOf(screenOfNote(item), item.project);
				const before = await placeNow();
				const pressed = await press(".dk-note", option.label);
				const arrived =
					pressed &&
					(await until(
						`location.pathname + location.search === ${JSON.stringify(want)}`,
						6_000,
					));
				if (arrived) await b.settle(400, 8_000);
				const there = arrived
					? await b.eval<{ kind: string; text: string }>(`({
							kind: document.querySelector(".dk-screen")?.dataset.kind ?? "",
							text: document.querySelector(".dk-screen__body")?.innerText ?? "",
						})`)
					: { kind: "", text: "" };
				check(
					arrived &&
						before !== want &&
						there.kind === screenOfNote(item).kind &&
						!there.text.includes("Nothing is here"),
					`${what} goes to ${want} (from ${before}; screen ${there.kind || "none"})${there.text.includes("This view is being rebuilt") ? " [being rebuilt]" : ""}`,
				);
				if (/^(host-pods|host-leases|trigger-rearm)/.test(name))
					await b.screenshot(join(out, `${name}-opened.png`));
				continue;
			}
			if (option.id === "answer") {
				const box = await b.eval<boolean>(
					`(document.querySelector(".dk-answer input")?.focus(), !!document.querySelector(".dk-answer input"))`,
				);
				if (box) await b.type("per line");
			}
			const raise = option.amount !== undefined;
			if (raise) {
				await until(
					`!!document.querySelector('.dk-note input[inputmode="decimal"]')`,
				);
				await b.eval(
					`(document.querySelector('.dk-note input[inputmode="decimal"]')?.select(), document.querySelector('.dk-note input[inputmode="decimal"]')?.focus(), 1)`,
				);
				await b.type("5");
			}
			await b.eval("(window.__calls = [], 1)");
			let pressed = await press(".dk-note", option.label, raise);
			// A discarding or unverifiable answer asks once more.
			if (pressed && option.confirm)
				pressed = await press('[role="alertdialog"]', option.label);
			const procedure = PROCEDURE[option.id];
			const called =
				pressed &&
				(await until(
					`window.__calls.includes(${JSON.stringify(procedure)})`,
					6_000,
				));
			const receipt =
				called &&
				(await until(
					`[...document.querySelectorAll(".dk-receipt")].some((e) => e.textContent.trim().length > 0)`,
					6_000,
				));
			const calls = await b.eval<string[]>("window.__calls");
			check(
				Boolean(receipt) && calls.every((c) => c === procedure),
				`${what} calls ${procedure} and leaves a receipt${pressed ? "" : " (could not be pressed)"}${called ? "" : ` (called ${calls.join() || "nothing"})`}`,
			);
		}
		const issues = b
			.takeIssues()
			.filter((i) => i.kind === "exception" || i.kind === "console")
			// The run the samples name does not exist: its page says so, and the
			// client's logger prints those refused reads.
			.filter(
				(i) => !(i.kind === "console" && /<< query #\d+ %cruns\./.test(i.text)),
			);
		check(
			issues.length === 0,
			`${name}: no console error${
				issues.length
					? `: ${issues
							.map((i) => i.text)
							.join(" | ")
							.slice(0, 600)}`
					: ""
			}`,
		);
	}
	// Commands, paths and ids are long and have no spaces to break at: the note
	// must wrap them, at a desktop and at a phone.
	const long = "0123456789abcdef".repeat(4);
	const longNote = hostSample("host-long-data", "remote_run", {
		target: "run",
		runId: RUN,
		remote: "unreachable",
		sentence:
			"mfw cannot reach this run's remote machine from here, so it can neither watch it nor stop it. It may be running and costing money. What it holds stays counted.",
		data: [
			{ label: "Run", text: RUN, by: "record" },
			{
				label: "Command that stops it, to run yourself",
				text: `ssh -p 2222 agent@build-box.internal.example pkill -f -- /home/agent/.mfw-runs/${long}/`,
				by: "record",
			},
			{ label: "This repository", text: `/srv/${long}/${long}`, by: "record" },
		],
	}).item;
	for (const [w, h] of [
		[1440, 900],
		[390, 844],
	] as const) {
		await b.setViewport(w, h, 1);
		const shown = await show({ ...longNote, attention: "act" });
		await b.settle(500, 8_000);
		const over = await b.eval<string[]>(
			`[...document.querySelectorAll(".dk-note, .dk-note .dk-quote, .dk-note blockquote, .dk-note button, .dk-note a")]
				.filter((e) => e.getBoundingClientRect().width > 0 && (e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).overflowX !== "visible" || e.getBoundingClientRect().right > window.innerWidth + 1))
				.map((e) => e.className || e.tagName)`,
		);
		const spill = await b.eval<number>(
			`Math.max(0, ...[...document.querySelectorAll(".dk-note blockquote")].map((e) => e.scrollWidth - e.clientWidth))`,
		);
		check(
			shown && over.length === 0 && spill <= 1,
			`long data wraps inside the note at ${w}x${h}${over.length ? ` (overflowing: ${over.join()})` : ""}${spill > 1 ? ` (a quotation spills ${spill}px)` : ""}`,
		);
		await b.eval(
			`(document.querySelector(".dk-note")?.scrollIntoView({ block: "start" }), 1)`,
		);
		await b.screenshot(join(out, `long-data-${w}.png`));
	}
	console.log(
		`note-actions: ${samples.length} notes, ${passed} passed, ${failed} failed`,
	);
} finally {
	await b.close();
	await server.stop();
	rmSync(work, { recursive: true, force: true });
}
process.exit(failed === 0 ? 0 : 1);
