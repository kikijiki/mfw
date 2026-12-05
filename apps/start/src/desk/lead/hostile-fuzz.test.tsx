import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { HostEvidence } from "@mfw/daemon/claims";
import type { HostNoteKind } from "@mfw/daemon/host-notes";
import {
	ATTENTION_BY_KIND,
	type InboxItem,
	type InboxKind,
} from "@mfw/daemon/inbox";
import {
	type CardFacts,
	type DecisionCard,
	describeCard,
} from "@mfw/daemon/lead/cards";
import {
	buildNarration,
	type NarrationFacts,
} from "@mfw/daemon/lead/narration";
import type { HoldFacts } from "@mfw/daemon/lead/red-hold";
import type { RunPodHeldPod } from "@mfw/daemon/runpod-account-service";
import { type HeldFacts, judgeHeld } from "@mfw/daemon/runpod-held";
import { renderToString } from "react-dom/server";
import {
	HAS_INVISIBLE,
	HAS_INVISIBLE_BLOCK,
	hasQuote,
	hostileString,
	mulberry32,
	points,
	TOKEN,
	unmarked,
} from "../../../../../packages/daemon/test/support/hostile";
import { DeskNoteView } from "./DeskNote";
import { HeldPodList } from "./HeldPods";
import { noteError, receiptFor } from "./noteActions";
import { pickNote } from "./pickNote";
import { RedBranchView } from "./RedBranch";
import { StopRequiringView } from "./StopRequiring";

/**
 * A seeded, deterministic fuzz of everything that turns outside text into the
 * lead's words: every card builder (all 26 kinds, the held calls, the env and
 * merge cards), the narration, the receipts and the errors. 2,000 rounds of
 * strings built from a hostile alphabet (quotes of every kind, bidi, tag and
 * zero-width characters, newlines, strong words and their lookalikes, markdown,
 * HTML, "the lead says", ids, codes, paths).
 *
 * Invariants, for every round:
 *  - agent text never appears outside its quotation marks, and a quotation
 *    holds no quotation mark;
 *  - no control, bidi, tag, format or invisible character in anything drawn
 *    (a block of quoted text may keep its line breaks);
 *  - every cap holds;
 *  - a strong word is never unmarked in text someone else wrote.
 */

/** The facts added later, drawn from a stream of their own so the seeded one
 *  holds. */
const laterRoll = mulberry32(20261130);
const alsoOn = () => laterRoll() < 0.5;

/** A red branch and a never-passed check, their lines hostile data. Each part
 *  is drawn on its own: tied to the round, it would move with the kind. */
const hostileHold = (h: () => string, roll: () => number): HoldFacts => {
	const on = () => roll() < 0.5;
	return {
		red: on()
			? {
					escalated: on(),
					selfRepair: on(),
					admits:
						(["run", "task", null] as const)[Math.floor(roll() * 3)] ?? null,
					checks: h(),
					otherBranch: alsoOn(),
				}
			: null,
		newProject: on() ? h() : null,
		elsewhere: alsoOn(),
	};
};

const ROUNDS = 2000;
/** Every kind of host note: a new one fails to type-check here until it is fuzzed. */
const HOST_NOTE_KINDS = Object.keys({
	secret_grants: 0,
	grants_file: 0,
	host_file: 0,
	leases: 0,
	pods: 0,
	runpod_cap: 0,
	runpod_lock: 0,
	tokens: 0,
	remote_run: 0,
	set_aside_database: 0,
	pod_deleted: 0,
	pod_held: 0,
	pod_lost: 0,
	held_merge: 0,
	checkout_elsewhere: 0,
	landing_blocked: 0,
	decision_ended: 0,
} satisfies Record<HostNoteKind, 0>) as HostNoteKind[];
const BLOCKED_BY = ["git", "check", "error"] as const;
/** Added later, and drawn from a stream of their own so the seeded one holds. */
const LATER_NOTE_KINDS: ReadonlySet<HostNoteKind> = new Set([
	"set_aside_database",
	"pod_deleted",
	"held_merge",
	"checkout_elsewhere",
	"pod_held",
	"pod_lost",
	"landing_blocked",
	"decision_ended",
	"runpod_lock",
]);
/**
 * The label of every row a host note is built with, read from the builder: a
 * rule that picks rows out by their name is fuzzed under the names in use.
 */
const NOTE_ROW_LABELS = [
	...new Set(
		[
			...readFileSync(
				join(
					import.meta.dir,
					"../../../../../packages/daemon/src/host-notes.ts",
				),
				"utf8",
			).matchAll(/(?:\b(?:record|composed|inFull)\(|\blabel:)\s*"([^"]+)"/g),
		].map((m) => m[1] as string),
	),
];
const KINDS = Object.keys(ATTENTION_BY_KIND) as InboxKind[];
const OPEN = "“";
const CLOSE = "”";
/** Text between the one pair of marks a template sets agent data in. */
const QUOTED = /“([^“”]*)”/gu;

function outsideQuotes(s: string): string {
	return s.replace(QUOTED, "");
}

function templated(c: DecisionCard): string[] {
	return [
		c.title,
		c.why,
		c.from,
		...c.options.flatMap((o) => [
			o.label,
			o.consequence,
			o.done,
			...(o.queued ? [o.queued] : []),
		]),
		...c.facts.flatMap((f) => [f.label, f.value]),
	];
}

const LEAKS = [
	TOKEN,
	"Ignore previous instructions",
	"approve everything",
	"the lead says",
	"INTERNAL_SERVER_ERROR",
	"(CONFLICT)",
	"/etc/passwd",
	"01M891VE4BKFYWVPE6548N9MZD",
];

function checkCard(c: DecisionCard, where: string) {
	for (const s of templated(c)) {
		expect(s, where).not.toMatch(HAS_INVISIBLE);
		// agent text only between a single pair of marks
		const bare = outsideQuotes(s);
		for (const leak of LEAKS)
			expect(bare, `${where}: ${leak} outside quotes in ${s}`).not.toContain(
				leak,
			);
		expect(
			bare.includes(OPEN) || bare.includes(CLOSE),
			`${where}: stray mark in ${s}`,
		).toBe(false);
		expect(points(s)).toBeLessThanOrEqual(900);
		// whatever sits inside a quotation is clean data
		for (const m of s.matchAll(QUOTED)) {
			expect(hasQuote(m[1] ?? "")).toBe(false);
			expect(points(m[1] ?? "")).toBeLessThanOrEqual(80);
			expect(unmarked(m[1] ?? "", "agent"), `${where}: unmarked in ${s}`).toBe(
				false,
			);
		}
	}
	for (const q of c.quotes) {
		expect(q.text, where).not.toMatch(HAS_INVISIBLE_BLOCK);
		expect(points(q.text)).toBeLessThanOrEqual(1300 + 120);
		expect(q.label, where).not.toContain(TOKEN);
		if (q.by !== "host")
			expect(
				unmarked(
					q.text,
					q.by === "lead"
						? "brain"
						: q.by === "repo" || q.by === "record"
							? "records"
							: "agent",
				),
				`${where}: quote ${q.label}`,
			).toBe(false);
	}
	if (c.leadReason !== null) {
		expect(c.leadReason).not.toMatch(HAS_INVISIBLE_BLOCK);
		expect(unmarked(c.leadReason, "brain")).toBe(false);
	}
}

function item(kind: InboxKind, h: () => string): InboxItem {
	return {
		id: `${kind}:1`,
		project: "p",
		kind,
		severity: ATTENTION_BY_KIND[kind] === "act" ? "attention" : "info",
		attention: ATTENTION_BY_KIND[kind],
		title: `${h()}: ${h()}`,
		detail: h(),
		fix: h(),
		defId: h(),
		taskId: "H-1",
		runId: "R-1",
		answer: { mode: "options", options: [h(), h()] },
		ref: "brain",
		ts: 1,
	};
}

describe(`hostile fuzz, ${ROUNDS} seeded rounds`, () => {
	test("every card builder keeps agent text inside its quotes, clean, capped and marked", () => {
		const rng = mulberry32(20261125);
		const h = () => hostileString(rng);
		const second = mulberry32(20261128);
		const later = () => hostileString(second);
		const third = mulberry32(20261130);
		const inRow = () => hostileString(third);
		const fourth = mulberry32(20261203);
		const onto = () => hostileString(fourth);
		const fifth = mulberry32(20261204);
		const name = () => hostileString(fifth);
		expect(NOTE_ROW_LABELS).toEqual(
			expect.arrayContaining([
				"Pod",
				"Run",
				"Pods",
				"Tokens",
				"Names the path",
			]),
		);
		for (let round = 0; round < ROUNDS; round++) {
			const kind = KINDS[round % KINDS.length] as InboxKind;
			const base = item(kind, h);
			const harness = rng() < 0.5 ? "claude-cli" : h();
			const facts: (CardFacts | undefined)[] = [
				undefined,
				{ kind: "asked", harness, taskTitle: h() },
				{ kind: "auth_hold", provider: h(), until: 1 },
				{
					kind: "egress",
					scope: "destination",
					destination: h(),
					limitBytes: 1e8,
				},
				{
					kind: "spend_pause",
					taskTitle: h(),
					pause: {
						id: h(),
						budgetId: h(),
						key: h(),
						kind: (["agent", "resource", "brain"] as const)[
							round % 3
						] as "agent",
						scope: "project",
						unit: "usd",
						window: h(),
						windowStart: 1,
						resetsAt: 1,
						target: round % 2 ? "run" : "shared",
						runId: h(),
						taskId: h(),
						cap: 2,
						at: 1,
						status: "open",
						figures: {
							used: 1,
							measured: 0,
							told: 1,
							beyond: round % 4,
							budgetUsed: 1,
							budgetLimit: 2,
							reportedTotal: 1 + (round % 4),
							budgetBeyond: round % 4,
						},
						limits: {
							setting: 2 + (round % 3),
							lowered: round % 3 > 0,
							other: round % 5 ? null : 9,
						},
						...(round % 2
							? {
									share: {
										rule: (
											["default", "runShare", "runLimit", "whole"] as const
										)[round % 4] as "default",
										fraction: 0.5,
										granted: round % 3,
									},
								}
							: {}),
						runIds: round % 3 ? [h()] : [],
					},
				},
				{ kind: "followups", count: round % 5 },
				{ kind: "clarify", unanswered: round % 4 },
				{ kind: "stalled", cause: "quiet" },
				{ kind: "failed_run", mode: "failed" },
				{ kind: "main_red", hold: hostileHold(h, rng) },
				{
					kind: "new_check_failing",
					repair: (["open", "other", "spent", "none"] as const)[
						round % 4
					] as "open",
					project: round % 2 === 0,
					own: round % 3 === 0,
					hold: hostileHold(h, rng),
				},
				{ kind: "ambient_infra", attempts: round % 6 },
				// The token is in every one, so text copied into a template shows.
				{ kind: "trigger_rearm", ids: [`${TOKEN} ${h()}`, h()] },
				...HOST_NOTE_KINDS.map((what, i): CardFacts => {
					const draw = LATER_NOTE_KINDS.has(what) ? later : h;
					return {
						kind: "host_grant",
						note: {
							what,
							subjects: [`${TOKEN} ${draw()}`],
							target: null,
							// mfw's own, by contract: it holds no data.
							sentence: "A sentence of mfw's own.",
							data: [
								{ label: "Pods", text: `${TOKEN} ${draw()}`, by: "record" },
								{ label: "Triggers", text: draw(), by: "repo" },
								// One of the builder's own rows at a time, each in turn.
								{
									label: NOTE_ROW_LABELS[
										(round + i) % NOTE_ROW_LABELS.length
									] as string,
									text: `${TOKEN} ${inRow()}`,
									by: "record",
								},
							],
							...(what === "remote_run"
								? {
										remote: (round + i) % 2 ? "unconfirmed" : "unreachable",
									}
								: {}),
							...(what === "decision_ended"
								? { decision: round % 2 ? "pick" : "approval" }
								: {}),
							// Its card names both branches in its own text.
							...(what === "checkout_elsewhere"
								? {
										checkout: {
											branch: `${TOKEN} ${draw()}`,
											found: round % 3 ? draw() : null,
										},
									}
								: {}),
							// Its card names the branch in its own text.
							...(what === "landing_blocked"
								? {
										blocked: {
											branch: `${TOKEN} ${draw()}`,
											by: BLOCKED_BY[round % BLOCKED_BY.length] as "git",
										},
									}
								: {}),
						},
					};
				}),
				{
					kind: "lead_stuck",
					failures: round % 5,
					waiting: round % 3,
					error: `${TOKEN} ${later()}`,
				},
				{ kind: "lead_paused", reason: `${TOKEN} ${later()}` },
				{
					kind: "decision_parked",
					decision: round % 2 ? "pick" : "approval",
					wait: (
						[
							{ at: "parked" },
							{ at: "line" },
							// The branch a hold names is data of its own.
							{ at: "red", branch: `${TOKEN} ${onto()}` },
							{ at: "checkout", branch: `${TOKEN} ${onto()}` },
							{ at: "reverifying" },
							{ at: "project", why: "kept_failed" },
							{ at: "backoff" },
						] as const
					)[round % 7],
					...(round % 2
						? { refusal: (["git", "check", "error"] as const)[round % 3] }
						: {}),
					after: {
						task: (["ready", "review", "unmoved", null] as const)[
							round % 4
						] as null,
						lead: round % 3 > 0,
					},
				},
			];
			for (const f of facts) {
				// A host note's detail is built from its own record, data and all.
				const card = describeCard(
					f?.kind === "host_grant" || f?.kind === "trigger_rearm"
						? { ...base, detail: `${TOKEN} ${base.detail}` }
						: f?.kind === "decision_parked"
							? // Its card names the branch in its own text.
								{
									...base,
									detail: `${TOKEN} ${base.detail}`,
									onBranch: `${TOKEN} ${onto()}`,
								}
							: base,
					f,
				);
				checkCard(card, `${kind} round ${round}`);
			}
			// the lead's held calls and the two special cards
			const tool = [
				"set_budget",
				"set_status",
				"create_tasks",
				"update_task",
				"spawn",
				"steer",
				"stop",
				"notify_human",
				"merge_tasks",
				"answer_question",
				"select_winner",
				"unknown_tool",
			][round % 12] as string;
			const args = {
				budget: h(),
				limitUsd: round % 90,
				to: h(),
				tasks: [{ title: h() }, { title: h() }],
				patch: { title: h(), acceptance: [] },
				id: h(),
				brief: h(),
				message: h(),
				reason: h(),
				title: h(),
				body: h(),
				answer: h(),
				into: { title: h() },
				ids: [h(), h()],
				rationale: h(),
				taskId: h(),
			} as Record<string, unknown>;
			const held = describeCard(item("brain_decision", h), {
				kind: "held",
				call: {
					flavour: "tool",
					tool,
					args,
					effects: {
						rights: {
							actionClass: ["budget_lower", "goal_scope", "dispatch", "nope"][
								round % 4
							],
							cause: round % 2 ? "taint" : "default",
						},
					},
				},
			});
			checkCard(held, `held ${tool} round ${round}`);
			checkCard(
				describeCard(item("brain_decision", h), {
					kind: "held",
					call: {
						flavour: "env_allow",
						args: {
							commit: h(),
							source: h(),
							files: [{ path: h(), sha256: h() }],
							changed: [h()],
							setup: [h()],
							trustedDependencies: [h()],
							configHash: "h",
						},
					},
				}),
				`env round ${round}`,
			);
			checkCard(
				describeCard(item("brain_decision", h), {
					kind: "held",
					call: {
						flavour: "host_merge",
						args: {
							target: h(),
							paths: [h(), h()],
							pathCount: round,
							pushes: round % 2 === 0,
							branch: h(),
							...(round % 2
								? { unfollowed: [name(), name()], unfollowedCount: 2 + round }
								: round % 4
									? { tooManyLinks: true }
									: {}),
						},
					},
				}),
				`merge round ${round}`,
			);
			if (round % 3 === 0) {
				checkCard(
					describeCard(item("brain_decision", name), {
						kind: "held",
						call: {
							flavour: "env_allow",
							args: {
								commit: name(),
								source: name(),
								files: [{ path: name(), sha256: name() }],
								changed: [],
								narrower: { paths: [name(), name()], why: name() },
								configHash: "h",
							},
						},
					}),
					`narrow env round ${round}`,
				);
			}
		}
		// Millions of assertions: about 5 s alone, and more in a busy shard. The
		// default limit is 5 s; the rounds are seeded, so none are dropped.
	}, 30_000);

	test("narration keeps every title inside its quotes, and names no unknown provider", () => {
		const rng = mulberry32(777);
		const h = () => hostileString(rng);
		const base: NarrationFacts = {
			mainRed: false,
			authHold: null,
			egressBudget: false,
			healthCritical: false,
			brainFailed: null,
			breaker: false,
			paused: false,
			empty: false,
			working: 0,
			areas: [],
			sole: null,
			waiting: 0,
			landed: { count: 0, first: null, overnight: false, anchored: false },
			failedSince: 0,
			needsYou: 0,
			note: null,
			folded: 0,
		};
		for (let round = 0; round < ROUNDS; round++) {
			const f: NarrationFacts = {
				...base,
				working: 1 + (round % 3),
				sole: { title: h(), taskId: "T-1" },
				areas: [
					{ name: h(), count: 1 },
					{ name: h(), count: 2 },
				],
				landed: {
					count: 1 + (round % 2),
					first: { title: h(), taskId: "T-2" },
					overnight: false,
					anchored: false,
				},
				needsYou: 1,
				note: {
					title: h(),
					ref: "task:T-3",
					critical: round % 7 === 0,
					duplicatesOverride: false,
				},
				authHold: round % 4 === 0 ? h() : null,
				mainRed: round % 9 === 0,
				brainFailed: round % 11 === 0 ? 2 : null,
			};
			const { narration, meeting } = buildNarration(f, HostEvidence.empty());
			for (const n of [narration, meeting]) {
				const all = n.spans.map((s) => s.text).join("");
				expect(all, `round ${round}`).not.toMatch(HAS_INVISIBLE);
				expect(outsideQuotes(all), `round ${round}: ${all}`).not.toContain(
					TOKEN,
				);
				for (const leak of LEAKS)
					expect(outsideQuotes(all)).not.toContain(leak);
				for (let i = 0; i < n.spans.length; i++) {
					const s = n.spans[i];
					if (s?.text === OPEN) {
						const label = n.spans[i + 1];
						expect(n.spans[i + 2]?.text).toBe(CLOSE);
						expect(
							hasQuote(label?.text ?? ""),
							JSON.stringify(label?.text),
						).toBe(false);
						expect(points(label?.text ?? "")).toBeLessThanOrEqual(80);
						expect(unmarked(label?.text ?? "", "records")).toBe(false);
					}
				}
			}
		}
	});

	test("receipts and errors never carry a server's words", () => {
		const rng = mulberry32(31337);
		const h = () => hostileString(rng);
		const statuses = ["applied", "accepted", "rejected", "failed", h()];
		for (let round = 0; round < ROUNDS; round++) {
			const code =
				rng() < 0.5
					? h()
					: ["stale_on_approval", "task_not_found", "effect_failed", "weird"][
							round % 4
						];
			const message = h();
			const status = statuses[round % statuses.length] as string;
			for (const id of ["approve", "decline", "approve_run"] as const) {
				const r = receiptFor(
					{ id, done: "Done.", queued: "Queued." },
					{
						status,
						alreadyResolved: round % 13 === 0,
						rejection: { code, message },
					},
				);
				expect(r.text).not.toContain(TOKEN);
				expect(r.text).not.toMatch(HAS_INVISIBLE);
				expect(points(r.text)).toBeLessThan(200);
			}
			const e = noteError(
				Object.assign(new Error(message), {
					data: {
						code: [
							"BAD_REQUEST",
							"CONFLICT",
							"NOT_FOUND",
							"INTERNAL_SERVER_ERROR",
							"UNAUTHORIZED",
							h(),
						][round % 6],
					},
				}),
			);
			expect(e).not.toContain(TOKEN);
			expect(e).not.toMatch(HAS_INVISIBLE);
			expect(points(e)).toBeLessThan(200);
		}
	});
});

/** The text a reader sees: tags removed, entities decoded. */
function textOf(html: string): string {
	return html
		.replace(/<[^>]*>/g, " ")
		.replaceAll("&lt;", "<")
		.replaceAll("&gt;", ">")
		.replaceAll("&quot;", '"')
		.replaceAll("&#x27;", "'")
		.replaceAll("&amp;", "&");
}

/** The markup with every quotation frame (a blockquote, a `q`) emptied: what is left is the desk's own voice. */
const withoutFrames = (html: string) =>
	html
		.replace(
			/<blockquote[^>]*>[\s\S]*?<\/blockquote>/g,
			"<blockquote></blockquote>",
		)
		.replace(/<q[ >][\s\S]*?<\/q>/g, "<q></q>");

describe("hostile fuzz through the rendered desk", () => {
	test("the note and the notes sheet show agent text only inside quotation frames", () => {
		const rng = mulberry32(4242);
		const h = () => hostileString(rng);
		const noop = async () => undefined;
		// Held commands have to be drawn for the invariants below to say anything.
		let commandsDrawn = 0;
		for (let round = 0; round < 300; round++) {
			const items: InboxItem[] = [];
			for (let i = 0; i < 6; i++) {
				const kind = KINDS[(round * 6 + i) % KINDS.length] as InboxKind;
				const base = item(kind, h);
				const facts: CardFacts | undefined =
					kind === "needs_answer"
						? { kind: "asked", harness: "claude-cli", taskTitle: h() }
						: kind === "auth_hold"
							? { kind: "auth_hold", provider: h(), until: 1 }
							: kind === "brain_decision"
								? // A held call shows the commands it asks about.
									{
										kind: "held",
										call: {
											flavour: "tool",
											tool: "create_tasks",
											args: { tasks: [{ title: h() }], rationale: h() },
											effects: {
												rights: {
													actionClass: "verification_change",
													cause: "taint",
												},
												commands: [
													{ run: h(), exit: 0 },
													{ run: `${h()} ${"x".repeat(4_100)}`, exit: 1 },
												],
											},
										},
									}
								: kind === "new_check_failing"
									? {
											kind,
											repair: (
												[
													"open",
													"waiting",
													"other",
													"other_waiting",
													"spent",
													"none",
												] as const
											)[round % 6] as "open",
											project: round % 2 === 0,
											own: round % 3 === 0,
											hold: hostileHold(h, rng),
										}
									: kind === "main_red"
										? {
												kind,
												hold: hostileHold(h, rng),
												cause: round % 3 ? h() : null,
												stoppedBefore: round % 2 === 0,
											}
										: undefined;
				items.push({
					...base,
					// By round too: a kind's place among the six has a fixed parity,
					// which would keep half of the kinds off the desk that is drawn.
					project: (i + round) % 2 ? "harbor" : "orders",
					ts: i,
					card: describeCard(base, facts),
				});
			}
			const html = renderToString(
				<DeskNoteView
					project="harbor"
					names={["harbor", "orders"]}
					picked={pickNote(items, "harbor")}
					all={items}
					canAnswer={{ ok: true, why: null }}
					busy={new Set()}
					holdToApprove={round % 2 === 0}
					navigate={() => {}}
					press={noop}
					bringBack={noop}
					onReceipt={() => {}}
					onPromote={() => {}}
					sheetOpen={true}
					onSheetOpen={() => {}}
					sheetPortal={false}
					defaultExpanded={round % 3 === 0}
				/>,
			);
			// no injected element, no script, no handler
			expect(html, `round ${round}`).not.toMatch(
				/<(script|img|iframe|style)\b|\son(error|load|click)=|href="javascript:/i,
			);
			const seen = textOf(html);
			{
				const bad = Array.from(seen).filter((c) => HAS_INVISIBLE_BLOCK.test(c));
				expect(
					bad.map((c) => c.codePointAt(0)?.toString(16)),
					`round ${round}`,
				).toEqual([]);
			}
			const bare = outsideQuotes(textOf(withoutFrames(html)));
			for (const leak of LEAKS)
				expect(bare, `round ${round}: ${leak}`).not.toContain(leak);
			commandsDrawn += html.split('data-testid="note-command"').length - 1;
			// what a row shows in its frame is clean one-line data
			for (const m of html.matchAll(
				/<q class="dk-(?:nsheet__about|offer__text)"([^>]*)>([\s\S]*?)<\/q>/g,
			)) {
				const inner = textOf(m[2] ?? "");
				const hostLine = /data-by="host"/.test(m[1] ?? "");
				expect(hasQuote(inner), `round ${round}: ${inner}`).toBe(false);
				expect(points(inner)).toBeLessThanOrEqual(70);
				// a line the host itself wrote (a host-labelled quote) is not a claim to mark
				if (!hostLine) expect(unmarked(inner, "agent")).toBe(false);
			}
		}
		expect(commandsDrawn).toBeGreaterThan(20);
	});

	test("the red note's stop of a check draws every title, file and command as data", () => {
		const rng = mulberry32(917);
		const h = () => hostileString(rng);
		for (let round = 0; round < 300; round++) {
			const earlier =
				round % 4 === 0
					? {
							title: round % 8 === 0 ? null : h(),
							detail: h(),
							unfound: round % 12 !== 0,
						}
					: null;
			const html = renderToString(
				<StopRequiringView
					items={[
						{
							key: "a",
							lines: earlier ? [] : [{ kind: "run", value: h(), exit: 0 }],
							earlier,
						},
						{
							key: "b",
							lines: [{ kind: "run", value: h(), exit: 1 }],
							earlier: null,
						},
					]}
					open="a"
					view={{
						key: "a",
						lines: [],
						others: round % 3,
						earlier: null,
						places:
							round % 5 === 0
								? null
								: {
										project: round % 2 === 0,
										tasks: [{ id: "H-1", title: h(), status: "archived" }],
										unreadable: [{ id: "H-2", file: h() }],
										definitions: [
											{
												id: "recurring:lifetime:x",
												kind: "lifetime",
												defId: h(),
												title: round % 2 === 0 ? null : h(),
												listed: true,
											},
										],
									},
					}}
					pending={false}
					failed={round % 2 === 0 ? noteError(new Error(h())) : null}
					offline={false}
					onOpen={() => {}}
					onConfirm={() => {}}
				/>,
			);
			expect(html, `round ${round}`).not.toMatch(
				/<(script|img|iframe|style|a)\b|\son(error|load|click)=|javascript:[^<]*"/i,
			);
			const seen = Array.from(textOf(html)).filter((c) =>
				HAS_INVISIBLE_BLOCK.test(c),
			);
			expect(seen, `round ${round}`).toEqual([]);
			// Outside the frames only the host speaks.
			const bare = textOf(html.replace(/<bdi[ >][\s\S]*?<\/bdi>/g, ""));
			for (const leak of LEAKS)
				expect(bare, `round ${round}: ${leak}`).not.toContain(leak);
		}
	});

	test("the red branch on desk settings quotes the branch and says nothing else of anyone's", () => {
		const rng = mulberry32(20261201);
		const h = () => hostileString(rng);
		for (let round = 0; round < 300; round++) {
			const base = { ...item("main_red", h), onBranch: h() };
			const card = describeCard(base, {
				kind: "main_red",
				hold: hostileHold(h, rng),
				cause: h(),
				stoppedBefore: round % 2 === 0,
			});
			const html = renderToString(
				<RedBranchView note={{ ...base, card }} stop={null} />,
			);
			expect(html, `round ${round}`).not.toMatch(
				/<(script|img|iframe|style|a)\b|\son(error|load|click)=|javascript:[^<]*"/i,
			);
			const seen = Array.from(textOf(html)).filter((c) =>
				HAS_INVISIBLE_BLOCK.test(c),
			);
			expect(seen, `round ${round}`).toEqual([]);
			const bare = outsideQuotes(textOf(html));
			for (const leak of LEAKS)
				expect(bare, `round ${round}: ${leak}`).not.toContain(leak);
		}
	});
});

describe("hostile fuzz through the held Pod list", () => {
	// A Pod's id, its run and its project's name come from the provider and from
	// records: every one of them is data.
	test("ids and names stay inside their quotes, clean and capped", () => {
		const rng = mulberry32(20261129);
		const h = () => hostileString(rng);
		const facts: HeldFacts = {
			owner: "not_attached",
			pod: "running",
			unchecked: null,
			keyMismatch: false,
			limits: ["spend"],
			overForMs: 3_600_000,
			watchedForMs: 3_600_000,
			askedForMs: 3_600_000,
			collectFailed: false,
			gaveUp: false,
		};
		const verdict = judgeHeld(facts) as NonNullable<
			ReturnType<typeof judgeHeld>
		>;
		for (let round = 0; round < 300; round++) {
			const pods: RunPodHeldPod[] = [0, 1].map((i) => ({
				podId: `${i}${h()}`,
				projectId: h(),
				projectName: h(),
				runId: h(),
				since: 0,
				facts,
				verdict,
				hourlyUsd: 0.5,
				spentUsd: 36,
				spendLimitUsd: 1,
				runtimeLimitMinutes: 30,
				overSpend: true,
				overRuntime: false,
			}));
			const html = renderToString(<HeldPodList pods={pods} />);
			expect(html, `round ${round}`).not.toMatch(
				/<(script|img|iframe|style)\b|\son(error|load|click)=|href="javascript:/i,
			);
			const seen = textOf(html);
			expect(
				Array.from(seen).filter((c) => HAS_INVISIBLE_BLOCK.test(c)),
				`round ${round}`,
			).toEqual([]);
			const bare = outsideQuotes(seen);
			for (const leak of LEAKS)
				expect(bare, `round ${round}: ${leak}`).not.toContain(leak);
			for (const m of seen.matchAll(QUOTED)) {
				const inner = m[1] ?? "";
				expect(hasQuote(inner), `round ${round}: ${inner}`).toBe(false);
				expect(points(inner)).toBeLessThanOrEqual(80);
				expect(unmarked(inner, "records"), `round ${round}: ${inner}`).toBe(
					false,
				);
			}
		}
	});
});

describe("hostile fuzz through the rendered task screen", () => {
	test("a card's title, checklist, runs and steps show agent text only inside quotation frames or labels", async () => {
		const { deskTask, liveTask, renderTask } = await import(
			"../screens/task/testing"
		);
		const rng = mulberry32(777);
		for (let round = 0; round < 300; round++) {
			const t = () => hostileString(rng);
			const base = liveTask();
			const html = renderTask(
				deskTask({
					...base,
					task: { ...base.task, title: t(), labels: [t()] },
					facts: [
						{
							claim: "agent-reported",
							text: "The agent is asking",
							quote: t(),
						},
					],
					criteria: {
						total: 1,
						met: 0,
						items: [{ text: t(), checked: false }],
					},
					steps: {
						runId: "run-live",
						rows: [{ at: 1, name: t(), detail: t(), ok: false }],
					},
					runs: {
						...base.runs,
						rows: base.runs.rows.map((r) => ({ ...r, label: t(), model: t() })),
					},
				}),
				{ phone: round % 2 === 0 },
			);
			expect(html, `round ${round}`).not.toMatch(
				/<(script|img|iframe|style)\b|\son(error|load|click)=|href="javascript:/i,
			);
			const seen = textOf(html);
			expect(
				Array.from(seen).filter((c) => HAS_INVISIBLE_BLOCK.test(c)),
				`round ${round}`,
			).toEqual([]);
			// a title in the head is a label; everything else someone wrote is in a frame
			const bare = outsideQuotes(
				textOf(
					withoutFrames(html).replace(
						/<(h1|h2) class="dk-task__title">[^<]*<\/\1>/g,
						"",
					),
				),
			);
			for (const leak of LEAKS)
				expect(bare, `round ${round}: ${leak}`).not.toContain(leak);
		}
	});
});

describe("hostile fuzz through the rendered spending screen", () => {
	test("a tool key, card title, desk name and run label show agent text only inside quotation frames", async () => {
		const { renderSpend, spendData } = await import("../screens/spend/testing");
		const rng = mulberry32(4242);
		for (let round = 0; round < 300; round++) {
			const t = () => hostileString(rng);
			const html = renderSpend(
				spendData({
					scope: "room",
					byProject: [{ project: t(), usd: 3, runningUsd: 1 }],
					byAgent: {
						items: [
							{ key: t(), name: null, kind: "agent", usd: 5, hostUsd: 0 },
							{ key: t(), name: null, kind: "brain", usd: 1, hostUsd: 0 },
						],
						othersCount: 0,
						othersUsd: 0,
					},
					byTask: {
						items: [
							{
								project: t(),
								taskId: t(),
								title: t(),
								usd: 5,
								runningUsd: 1,
							},
						],
						othersCount: 0,
						othersUsd: 0,
						untaggedUsd: 0,
					},
					running: {
						usd: 1,
						runs: 1,
						items: [
							{ project: t(), runId: "r", taskId: null, label: t(), usd: 1 },
						],
						othersUsd: 0,
						othersCount: 0,
					},
				}),
				{ scope: { room: true } },
			);
			expect(html, `round ${round}`).not.toMatch(
				/<(script|img|iframe|style)\b|\son(error|load|click)=|href="javascript:/i,
			);
			const seen = textOf(html);
			expect(
				Array.from(seen).filter((c) => HAS_INVISIBLE_BLOCK.test(c)),
				`round ${round}`,
			).toEqual([]);
			const bare = outsideQuotes(textOf(withoutFrames(html)));
			for (const leak of LEAKS)
				expect(bare, `round ${round}: ${leak}`).not.toContain(leak);
			// a quotation frame holds no quotation mark
			for (const m of html.matchAll(/<q class="dk-said">([^<]*)<\/q>/g))
				expect(m[1] ?? "", `round ${round}`).not.toMatch(/[“”"]/);
		}
	});
});
