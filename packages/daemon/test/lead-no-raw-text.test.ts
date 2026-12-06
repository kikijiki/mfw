import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * The structural guard behind the lead's trust rules. Text that an agent, the
 * repository or a person wrote must reach a visible string only through the
 * shared sanitizer (`lead/quote-data.ts`: quoteData, quoteBlock, sanitizeData)
 * or `quote()`. This scans the lead's code, the inbox's card inputs and the
 * desk's UI for template literals that interpolate a value NAMED like text
 * (title, question, message, name, branch, path, provider, reason, detail,
 * text, label, key, ...) without one of those wrappers, and for the same
 * values joined with `+`.
 *
 * Two cheap dataflow steps run on top of the name check:
 *  - a template that interpolates ANY field of a value whose name marks it as
 *    outside data (ROOTS: item, args, call, facts, row, quote ...) is flagged,
 *    whatever the field is called (`${args.x}`);
 *  - a local assigned from a flagged expression (`const s = item.detail`) is an
 *    alias, and interpolating the alias is flagged too.
 *
 * Remaining blind spots, honestly: a value passed through a helper function and
 * interpolated under an innocent name; text built with `.join()`/`.concat()`/
 * `.replace()` and no template; values read from a map by a computed key; and
 * anything outside the three trees (the legacy pages, the API routers other
 * than lead.ts). The fuzz test (`hostile-fuzz.test.ts`) covers the first two
 * by running the builders on hostile input; the legacy pages are on the
 * deletion list.
 *
 * Every hit must be listed in REVIEWED with the reason it is safe. A new hit
 * fails the test until someone reads it; a listed line that no longer exists
 * fails too, so the list cannot rot.
 */

const ROOT = join(import.meta.dir, "..", "..", "..");
/**
 * Every component that prints data of a change. They are in the template scan
 * here and, from the same list, in the JSX scan of
 * `apps/start/src/features/review/change-views.test.ts`.
 */
const CHANGE_VIEWS: string[] = JSON.parse(
	readFileSync(
		join(ROOT, "apps/start/src/features/review/change-views.json"),
		"utf8",
	),
);
const DIRS = ["packages/daemon/src/lead", "apps/start/src/desk"];
const FILES = [
	"packages/daemon/src/inbox.ts",
	// what a chat answer's words are before the owner reads them
	"packages/daemon/src/brain-runtime/chat-answer.ts",
	"packages/daemon/src/brain-runtime/chat-spans.ts",
	"packages/daemon/src/brain-runtime/clip.ts",
	"packages/daemon/src/brain-runtime/chat-fallback.ts",
	// the stream's lifecycle: one of them writes sentences into the page by hand
	"apps/start/src/lib/restore-guard.ts",
	"apps/start/src/lib/live-lifecycle.ts",
	// the merge lifecycle: what is said about an approval and its landing,
	// and every view of the change it is given for
	...CHANGE_VIEWS,
	"packages/daemon/src/merge-approval.ts",
	"packages/daemon/src/landing-gate.ts",
	"packages/daemon/src/landing-checks.ts",
	"packages/daemon/src/landing-block.ts",
	"packages/daemon/src/group-pick.ts",
	// the owner's pick or approval, and why something else ended it
	"packages/daemon/src/owner-decision.ts",
	"packages/api/src/owner-decision.ts",
	"packages/daemon/src/landing-verify.ts",
	"packages/daemon/src/check-policy.ts",
	"packages/daemon/src/task-substance.ts",
	"packages/daemon/src/run-checks.ts",
	"packages/daemon/src/checks-baseline.ts",
	"packages/daemon/src/unreadable-card.ts",
	"packages/daemon/src/isolated.ts",
	"packages/api/src/invalid-input.ts",
	"apps/start/src/features/review/CheckPlanPanel.tsx",
	"apps/start/src/features/settings/ProjectChecksCard.tsx",
	"packages/daemon/src/automatic-landing.ts",
	"apps/start/src/features/tasks/ApprovalHint.tsx",
	"apps/start/src/lib/live.ts",
	"apps/start/src/lib/shownData.ts",
	"packages/daemon/src/checks-on-main.ts",
	"packages/daemon/src/new-check-task.ts",
	// the checks never seen passing, and the commands the lead may reuse
	"packages/daemon/src/unmet-checks.ts",
	"packages/daemon/src/lead-commands.ts",
	"apps/start/src/features/settings/LeadCommandsCard.tsx",
	"packages/daemon/src/earlier-sweep-records.ts",
	"apps/start/src/features/settings/ChecksProtection.tsx",
	"apps/start/src/features/settings/HeldChecksCard.tsx",
	"apps/start/src/features/tasks/HeldChecksPanel.tsx",
	// a path refusal: the quotes the API sends, and the list that draws them
	"packages/daemon/src/refusal-view.ts",
	"apps/start/src/lib/RefusalQuotes.tsx",
	"packages/daemon/src/desk-notices.ts",
	// what the server says while it is still starting, and the browser's side of it
	"packages/daemon/src/boot-progress.ts",
	"apps/start/src/server/startup.ts",
	"apps/start/src/lib/starting.ts",
	// a desk's name as the older screens draw it and quote it
	"apps/start/src/lib/shown-name.ts",
	// what the host's own records say on a desk's inbox
	"packages/daemon/src/host-notes.ts",
	"packages/daemon/src/host-remote-runs.ts",
	"packages/daemon/src/grant-file.ts",
	"packages/daemon/src/stranded-grants.ts",
	// the run page's completion steps: what a step recorded, and why one waits
	"apps/start/src/features/transcript/RunJournal.tsx",
	// the confirm of a start past a spending limit, and what is said about holds
	"apps/start/src/components/OverBudgetConfirm.tsx",
	"apps/start/src/lib/over-budget.ts",
	"apps/start/src/lib/holds.ts",
];

const walk = (d: string): string[] =>
	readdirSync(d).flatMap((n) => {
		const p = join(d, n);
		if (statSync(p).isDirectory()) return walk(p);
		return /\.tsx?$/.test(n) && !/\.test\.tsx?$/.test(n) ? [p] : [];
	});

const NAMES =
	/\b(title|question|message|name|branch|path|paths|provider|reason|detail|text|label|key|rationale|destination|body|error|command|summary|note|source|target|harness|slug|id)\b/i;
/** `taskTitle` and `item.defId` are split into words first, so a camel-cased name is read as what it names. */
const named = (expr: string) =>
	NAMES.test(expr.replace(/([a-z])([A-Z])/g, "$1 $2"));
/** Names that mean "a value that came from outside": a card's input, a held call's arguments, a fact row. */
const ROOTS = /^(item|args|call|facts|row|note|quote|issue|input|raw)\b/;
/** An assignment that is a comparison, a count or a choice between fixed words does not carry text. */
const NOT_TEXT =
	/===|!==|\?\s|\.length|\bNumber\(|\bMath\.|\bnum\(|\bstrings\(|\bArray\./;
const SAFE =
	/^(h\.)?(quoteData|sanitizeData|quoteBlock|showName|providerName|budgetName|quoteName|deskName|plural|numberWord|amount|dollars|when|cap)\(/;
/** A bare value or a field of one, the way a raw string is handed on. */
const RAW_VALUE = /^[A-Za-z_][\w]*(\??\.[A-Za-z_]\w*)*$/;

/** What a (possibly nested) ternary can evaluate to; none when it is no ternary. */
function ternaryBranches(expr: string): string[] {
	const at = expr.search(/\?(?![.?])/);
	if (at < 0) return [];
	return expr
		.slice(at + 1)
		.split(/\?(?![.?])|(?<!\?):/)
		.map((part) => part.trim());
}

interface Hit {
	file: string;
	expr: string;
}

/** The hits in one file's text. */
export function scanText(file: string, text: string): Hit[] {
	const hits: Hit[] = [];
	// aliases: `const s = <a flagged expression>`
	const aliases = new Set<string>();
	for (const m of text.matchAll(
		/\b(?:const|let)\s+([A-Za-z_]\w*)\s*(?::[^=]+)?=\s*([^;\n]+)/g,
	)) {
		const rhs = (m[2] ?? "").trim();
		if (SAFE.test(rhs) || NOT_TEXT.test(rhs)) continue;
		if (named(rhs) || ROOTS.test(rhs)) aliases.add(m[1] ?? "");
	}
	// A ternary is judged by what it can give, not by its condition: `const s =
	// x ? null : p.key` hands the raw key on, however the condition reads.
	for (const m of text.matchAll(
		/\b(?:const|let)\s+([A-Za-z_]\w*)\s*(?::[^=;]+)?=\s*([^;{}`]{0,300}?);/g,
	)) {
		const branches = ternaryBranches(m[2] ?? "");
		if (
			branches.some(
				(b) =>
					RAW_VALUE.test(b) &&
					// a count, not the text it counts
					!/\.length$/.test(b) &&
					(named(b) || ROOTS.test(b)),
			)
		)
			aliases.add(m[1] ?? "");
	}
	const flagged = (expr: string): boolean => {
		if (SAFE.test(expr)) return false;
		if (named(expr)) return true;
		const root = /^[(!]*\s*([A-Za-z_]\w*)/.exec(expr)?.[1] ?? "";
		return ROOTS.test(root) || aliases.has(root);
	};
	for (const m of text.matchAll(/`(?:[^`\\]|\\.)*`/gs)) {
		for (const e of m[0].matchAll(/\$\{((?:[^{}]|\{[^{}]*\})*)\}/g)) {
			const expr = (e[1] ?? "").replace(/\s+/g, " ").trim();
			if (flagged(expr)) hits.push({ file, expr });
		}
	}
	for (const line of text.split("\n")) {
		if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue;
		for (const m of line.matchAll(
			/(?:["'`]\s*\+\s*([A-Za-z_][\w.?()[\]]*))|(?:([A-Za-z_][\w.?()[\]]*)\s*\+\s*["'`])/g,
		)) {
			const expr = m[1] ?? m[2] ?? "";
			if (flagged(expr)) hits.push({ file, expr: `+ ${expr}` });
		}
	}
	// A check's own words are called `value`, and often reach the screen
	// through `.map().join()` with no template for the rules above to read.
	for (const line of text.split("\n")) {
		if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue;
		if (!/\b(l|line|c|check)\.value\b/.test(line)) continue;
		if (/sanitizeData\(|quote\(|<Value value=\{line\.value\} \/>/.test(line))
			continue;
		hits.push({ file, expr: `value: ${line.trim()}` });
	}
	return hits;
}

export function scan(): Hit[] {
	const all = [
		...DIRS.flatMap((d) => walk(join(ROOT, d))),
		...FILES.map((f) => join(ROOT, f)),
	];
	return all.flatMap((f) =>
		scanText(relative(ROOT, f), readFileSync(f, "utf8")),
	);
}

/** [file, expression, why it is safe]. The file is matched as a prefix, the expression exactly or by pattern. */
const REVIEWED: [string, string | RegExp, string][] = [
	[
		"packages/daemon/src/lead/cards.ts",
		"shown.slice(0, NAME_LINE)",
		"a prefix of what `quoted` made of a name, escaped already and closed again on the same line",
	],
	[
		"packages/daemon/src/lead/cards.ts",
		/^narrower \? "The new approval covers /,
		"two fixed sentences of mfw's own, chosen by whether the card is that question",
	],
	[
		"packages/daemon/src/landing-block.ts",
		"target",
		"a ref name given to git as one argument and a path of git's lock file to look for; neither is ever shown",
	],
	[
		"packages/daemon/src/landing-checks.ts",
		"p.text",
		"a command's own characters for the owner to read: plain ASCII, or a glyph with its code after it; callers quote and sanitise it in sentences",
	],
	[
		"packages/daemon/src/host-notes.ts",
		/^(pods|leases)\.length$|^problem\.at\?\.(line|column) \?\? 0$/,
		"counts and a line and column number",
	],
	[
		"packages/daemon/src/host-notes.ts",
		"d.label",
		"a host-written label of a datum; the text beside it goes into quotation marks, through quoteData unless it is a host-built command",
	],
	[
		"packages/daemon/src/host-notes.ts",
		'd.command ? d.text : quoteData(d.text, d.whole ? WHOLE_DATUM : 600, "repo")',
		"cut longer only for a datum flagged whole (what says which thing is meant, such as an id or a path), and sanitised the same; raw only for a datum flagged as a command, which only the remote-run note sets, on what sshStopCommand or podRemoveCommand built from parts that match their allowlists (no quotation mark of the frame, no control or invisible character); quoteData would drop the command's own shell quotes (remote-commands.test.ts)",
	],
	[
		"packages/daemon/src/host-notes.ts",
		"podId",
		"a Pod id inside a command, only when it is one plain word; the command is quoted record data",
	],
	[
		"packages/daemon/src/host-notes.ts",
		"p.podId",
		"a deleted Pod's id inside a record datum: the card draws it in a quote frame through quote(), and the plain detail quotes it through quoteData",
	],
	[
		"packages/daemon/src/host-remote-runs.ts",
		/^(lease\.podId|run\.targetLeaseRef \?\? "none"|hostId)$/,
		"parts of a remote run's `where` or `claimed`, which are only ever datum text: the card draws each in a quote frame through quote(), and the plain detail quotes it through quoteData",
	],
	[
		"packages/daemon/src/lead/desk-name.ts",
		"base",
		"a stored desk name being numbered at config load; it is the desk's name itself, which every screen sanitises where it draws it",
	],
	[
		"packages/daemon/src/lead/desk-name.ts",
		"key",
		"a prefix compared with the desks' names to match an address; never drawn",
	],
	[
		"packages/daemon/src/lead/quote-data.ts",
		"sliceWhole(text, Math.max(0, max - 1)).trimEnd()",
		"inside the sanitiser's own cap: it cuts text its callers have already sanitised",
	],
	[
		"apps/start/src/desk/motion/AgentMark.tsx",
		"who",
		"the name (or harness word) its caller passes: NowRow passes agentNameOf and dataLabel, both through the shared sanitizer and the name quoted by `said`; the catalog passes fixed words",
	],
	[
		"packages/daemon/src/merge-approval.ts",
		"runId",
		"a run id inside the engine_kv key of an approval record, never drawn",
	],
	[
		"packages/daemon/src/owner-decision.ts",
		"taskId",
		"a task id inside the engine_kv key of the owner's decision, never drawn",
	],
	[
		"packages/daemon/src/landing-verify.ts",
		"job.runId",
		"a run id inside the label of a check's disposable clone: a directory name, never drawn",
	],
	[
		"packages/daemon/src/checks-baseline.ts",
		"taskId",
		"a task id inside the engine_kv key of a task's check baseline, never drawn",
	],
	[
		"packages/daemon/src/run-checks.ts",
		"runId",
		"a run id inside the engine_kv key of a run's check record, never drawn",
	],
	[
		"packages/api/src/invalid-input.ts",
		'parts.join("; ")',
		"every part is sanitizeData() of a schema issue's field path and message",
	],
	[
		"packages/daemon/src/checks-on-main.ts",
		"taskId",
		"a task id inside the engine_kv key of the checks a task's landing ran, never drawn",
	],
	[
		"packages/daemon/src/checks-on-main.ts",
		'taskBaselineKey("")',
		"the fixed prefix of the engine_kv keys of the tasks' check baselines, a query pattern never drawn",
	],
	[
		"packages/daemon/src/checks-on-main.ts",
		"runId",
		"a run id inside the engine_kv key of what passed on a merge commit about to land, never drawn",
	],
	[
		"packages/daemon/src/new-check-task.ts",
		"branch",
		"the integration branch inside a task's description: board data, shown wherever a task's own description is",
	],
	[
		"packages/daemon/src/new-check-task.ts",
		"value: const value = revealHidden(sliceCodePoints(line.value, SHOWN_WHOLE));",
		"a check going into a task's description, as an indented code block with every character that is not plain ASCII written out as its code. The line is reviewed whole: without `revealHidden` it is another line, and fails",
	],
	[
		"packages/daemon/src/new-check-task.ts",
		"value: const cut = Array.from(line.value).length - SHOWN_WHOLE;",
		"how many characters of the check are not shown, a number",
	],
	[
		"apps/start/src/desk/lead/StopRequiring.tsx",
		"value: “<Revealed value={line.value} />”",
		"the whole check the owner is asked to stop, inside its quote frame, drawn by Revealed: every character that is not plain ASCII is named by its code",
	],
	[
		"apps/start/src/desk/lead/DeskNote.tsx",
		"command.exit",
		"the exit code a held command expects, kept only when it is an integer, said outside the command's frame",
	],
	[
		"apps/start/src/desk/lead/DeskNote.tsx",
		"command.more",
		"how many characters of a long command are not shown, a number the host counts",
	],
	[
		"apps/start/src/features/settings/ProjectChecksCard.tsx",
		"command.moreCards",
		"a count the host made of the cards past those it names",
	],
	[
		"apps/start/src/lib/live.ts",
		"taskId",
		"a task id inside a key of the in-memory set of cards to read again, never drawn",
	],
	[
		"packages/daemon/src/lead/since.ts",
		"id",
		"a task id inside a `task:<id>` node ref on a label span; the span schema holds it to NODE_REF, and it is never drawn as text",
	],
	[
		"packages/daemon/src/lead/since.ts",
		'n === 1 ? "question" : "questions"',
		"a host-written plural word chosen by a count",
	],
	[
		"packages/daemon/src/lead/narration.ts",
		"sp.text",
		"joins spans that were sanitised and guarded when they were built",
	],
	[
		"packages/daemon/src/lead/glance.ts",
		"events.taskId",
		"a column reference inside a SQL template, never drawn",
	],
	[
		"packages/daemon/src/lead/narration.ts",
		/^(f\.sole\.taskId|first\.taskId|w\.sole\.taskId)$/,
		"a task id inside a `task:<id>` ref, which Builder.span drops unless NODE_REF accepts it",
	],

	[
		"packages/daemon/src/lead/plan.ts",
		/^(scopeId \?\? "root"|goalId)$/,
		"host node ids used as keys and refs",
	],
	[
		"packages/daemon/src/lead/plan.ts",
		/^(cut|cls|dep)$/,
		"`cut` is the surrogate-safe cut of a label that clip() already sanitised; `cls` and `dep` are a fold class and a node id used in keys",
	],
	[
		"packages/daemon/src/lead/cards.ts",
		/^args\.\w+ (===|!==) .* \? /,
		"a choice between two fixed phrases, made by a flag in the call",
	],
	["apps/start/src/desk/lead/presence.ts", "input.actItems", "a number"],
	[
		"apps/start/src/desk/shell/screen.ts",
		"base",
		"the app's mount path from the build, not text",
	],
	[
		"packages/daemon/src/lead/plan.ts",
		"id",
		"a host node id inside a ref that NODE_REF validates",
	],
	[
		"packages/daemon/src/lead/cards.ts",
		"name",
		"the result of budgetName(): sanitised and set in quotation marks",
	],
	[
		"packages/daemon/src/lead/cards.ts",
		/^(branchPhrase\((item\.onBranch|wait\.branch)\)|capital\(branch\))$/,
		"branchPhrase(): the branch sanitised, claim-guarded as repository data and set in quotation marks, or the host's own words",
	],
	[
		"packages/daemon/src/lead/cards.ts",
		"branch",
		"the stuck-landing card's `branch`: branchPhrase() of the note's branch, or the words “the branch”",
	],
	[
		"packages/daemon/src/lead/cards.ts",
		"choiceWaits(wait, branch)",
		"the host's own sentence for what a failing choice's job waits on, chosen by codes; the one datum in it is `branch`, a branchPhrase()",
	],
	[
		"apps/start/src/features/review/DecisionBar.tsx",
		"branchPhrase(pause.branch ?? target)",
		"the same quoted branch phrase, from the red's recorded branch or the merge job's own target",
	],
	[
		"packages/daemon/src/brain-runtime/chat-fallback.ts",
		"branchPhrase(s.integrationBranch)",
		"the same quoted branch phrase",
	],
	[
		"packages/daemon/src/lead/plain-errors.ts",
		/^(name|branchPhrase\(targetBranch\))$/,
		"`name` is quoteData()'s output, set in quotation marks; the other is the phrase built from it",
	],
	[
		"packages/daemon/src/lead/since.ts",
		'target ?? ""',
		"part of the key that groups events into moments, never drawn",
	],
	[
		"packages/daemon/src/lead/cards.ts",
		/^facts\.(from|pids\.join\(", "\))$/,
		"process numbers the host read from /proc and its own words for a kind of holder, inside text handed to quote()",
	],
	[
		"packages/daemon/src/lead/cards.ts",
		"source",
		"matched against /^[a-z][a-z0-9._-]{0,23}$/ or replaced by 'unknown'",
	],
	[
		"packages/daemon/src/lead/cards.ts",
		"envReachStatement(source)",
		"same checked source; the sentence is the host's",
	],
	[
		"packages/daemon/src/lead/cards.ts",
		"String(f.path)",
		"builds the text handed to quote(), which sanitises and guards it",
	],
	[
		"packages/daemon/src/lead/quote-data.ts",
		"text",
		"the sanitizer itself, working on already-sanitised text",
	],
	[
		"apps/start/src/desk/beats/engine.ts",
		"id",
		"the listener key `beat:<id>` / `land:<id>` of an in-memory map: never drawn, never in a sentence",
	],
	[
		"apps/start/src/desk/beats/series.ts",
		"id",
		"the series key `run:<id>` / `task:<id>` of an in-memory ring: never drawn, never in a sentence",
	],
	[
		"apps/start/src/desk/beats/useDeskBeats.ts",
		"id",
		"the same listener key, built for `useSyncExternalStore`: never drawn, never in a sentence",
	],
	[
		"apps/start/src/desk/beats/PulseLine.tsx",
		"label",
		"the whose-pulse phrase: callers pass host words or deskName() of the owner's own project name, and it goes into the text equivalent only",
	],
	[
		"apps/start/src/desk/lead/LeadSide.tsx",
		"name",
		"deskLabel() of the owner's own project name (sanitised and capped), never agent text",
	],
	[
		"apps/start/src/desk/lead/NotesSheet.tsx",
		"name",
		"deskLabel() of the owner's own project name (sanitised and capped), never agent text",
	],
	[
		"apps/start/src/desk/shell/ScreenFrame.tsx",
		"deskFullName(project)",
		"the tab row's accessible name: the owner's project name, sanitised and capped at 120 characters (deskLabel.ts)",
	],
	[
		"apps/start/src/desk/shell/deskStrip.ts",
		"name",
		"the owner's project name",
	],
	[
		"apps/start/src/desk/shell/ChromeStrip.tsx",
		"t.label",
		"the strip's own words for a desk's state (host templates)",
	],
	[
		"apps/start/src/desk/shell/ChromeStrip.tsx",
		"full",
		"deskFullName() (sanitised, capped at 120) of the owner's own project name, in the desk tab's screen-reader words after its short form",
	],
	[
		"apps/start/src/desk/shell/NoDeskScreen.tsx",
		"t.label",
		"the strip's own words for a desk's state (host templates); the name from the address goes through quoteData into a <q> frame",
	],
	[
		"apps/start/src/desk/shell/Chrome.tsx",
		/^view\.needsTotal/,
		"a count choosing 'note' or 'notes'",
	],
	[
		"apps/start/src/desk/lead/DeskNote.tsx",
		/^q\.(label|text)$/,
		"a React key, not drawn",
	],
	[
		"apps/start/src/desk/lead/DeskNote.tsx",
		/^(o|primary)\.label$/,
		"an option label of the server's card: every one is a host literal (lead-cards.test.ts)",
	],
	[
		"apps/start/src/desk/lead/DeskNote.tsx",
		"title",
		"card.title, already built from sanitised pieces, spoken once to assistive tech",
	],
	[
		"apps/start/src/desk/lead/DeskNote.tsx",
		"label",
		"raiseLabel: the card option's own host literal ('Raise the limit'), followed by an amount that parsed as a positive finite number",
	],
	[
		"apps/start/src/desk/shell/crumb.ts",
		'name.replace(/^The /, "the ")',
		"the breadcrumb's screen name, always one of the host's own literals in NAMES: no id or title can reach it",
	],
	[
		"apps/start/src/desk/shell/",
		/^(path|key|id|screen\.id|id\.slice\(.*\))$/,
		"route parameters, URLs and DOM ids: addresses, not sentences",
	],
	[
		"apps/start/src/desk/ui/",
		/^(id|t\.name)$/,
		"DOM ids and the catalog's own fixed names",
	],
	[
		"apps/start/src/desk/ui/catalogTokens.ts",
		"name",
		"the catalog's own fixed token names",
	],
	[
		"packages/daemon/src/inbox.ts",
		/.*/,
		"the legacy item.title / detail / fix strings, built from host data and from agent data (task titles, run labels). Nothing in the desk draws them: cards read them only through quote() (sanitised, guarded) and narration only through cleanTitle(); Home draws them as React text",
	],

	// ---- the conversation (apps/start/src/desk/lead: chatRows, Conversation): every drawn string goes through the sanitizer (sanitizeBlock, sanitizeData, quoteData) ----
	[
		"apps/start/src/desk/lead/chatRows.ts",
		"last.text",
		"cutParts adds the ellipsis to the last of parts that answerParts already put through neutralizeRun; capGuarded chose the cut",
	],
	[
		"apps/start/src/desk/lead/chatRows.ts",
		/^(row|direction|receipt)\.id$/,
		"list keys of the thread's items, never drawn",
	],
	[
		"apps/start/src/desk/lead/Talk.tsx",
		"remaining",
		"a count of characters left under the limit: a number",
	],
	[
		"apps/start/src/desk/lead/Conversation.tsx",
		"c.id",
		"React keys of an answer's citations (the drawn label is citationLink's sanitised one)",
	],

	[
		"packages/daemon/src/lead/spend.ts",
		"id",
		"isId composes `run:<id>` only to put an id through the node ref grammar; never drawn",
	],

	// ---- what a chat answer says (brain-runtime/chat-spans, chat-fallback) ----
	[
		"packages/daemon/src/brain-runtime/chat-spans.ts",
		"c.id",
		"a citation's id inside a `kind:id` ref that NODE_REF and parseNodeRef must accept; never drawn",
	],
	[
		"packages/daemon/src/brain-runtime/chat-spans.ts",
		"s.text",
		"composeAnswer sets a DATA span between the host's own quotes; the span was cut from text with no quote mark in it (sanitizeData in chat-answer, or the host's records answer)",
	],
	[
		"packages/daemon/src/brain-runtime/chat-fallback.ts",
		/^idText\((r\.id|String\(d\.action \?\? d\.kind\))\)$/,
		"idText is sanitizeData: an id or a host enum with no quote mark or hidden character",
	],
	[
		"packages/daemon/src/brain-runtime/chat-fallback.ts",
		/^quoted\((i\.title|b\.key)\)$/,
		"quoted is quoteData between the host's own curly quotes, which the datum cannot hold",
	],
	[
		"packages/daemon/src/brain-runtime/chat-fallback.ts",
		/^(d\.id|c\.id)$/,
		"a decision's integer id in a records line, and a citation key used only to drop duplicates",
	],
	[
		"packages/daemon/src/brain-runtime/chat-fallback.ts",
		/^(why|text)$/,
		"the fallback's own host-written reason line joined to the records answer built above",
	],

	// ---- the plan screen (apps/start/src/desk/plan): every agent-written string goes through data.tsx (quoteData) ----
	[
		"apps/start/src/desk/plan/data.tsx",
		"dataTitle(raw, max)",
		"this IS the sanitizer call: `said` wraps dataTitle (quoteData) in quotation marks, and the data has none",
	],
	[
		"apps/start/src/desk/plan/planView.ts",
		/^title\[(0|title\.length - 1)\] \?\? ""$/,
		"nodeLabel putting the host's own quotation marks round the lines wrapTitle cut from nodeName's sanitised title, which holds none",
	],
	[
		"apps/start/src/desk/plan/planView.ts",
		"said(g.name, 60)",
		"`said` is the data.tsx wrapper over quoteData, inside quotation marks",
	],
	[
		"apps/start/src/desk/plan/planView.ts",
		"name",
		"nodeSentence: `name` is said(node.title) (sanitised, in quotation marks) or a fold's host-written count",
	],
	[
		"apps/start/src/desk/plan/planView.ts",
		/^(w|t)$/,
		"wrapTitle's words (cut from a title that nodeName already sanitised, by code point) and formatDuration's host-written 'working, 38m'",
	],
	[
		"apps/start/src/desk/plan/planView.ts",
		"n === 1 ? one : many",
		"picks between two host-written words of a plural",
	],
	[
		"apps/start/src/desk/plan/planView.ts",
		'plan.scope?.id ?? "root"',
		"a host node id inside a fold's key, never drawn as text",
	],
	[
		"apps/start/src/desk/plan/PhonePath.tsx",
		/^nodes\.length( === 1 \? "step" : "steps")?$/,
		"a count and a host-written plural word",
	],
	[
		"apps/start/src/desk/plan/PhonePath.tsx",
		"n.id",
		"a host node id, shown beside 'card' as the card's number and used as a React key",
	],
	[
		"apps/start/src/desk/plan/NodePeek.tsx",
		"lastTried(node.note.holder)",
		"host words alone (run-phase.ts) for a holder from a closed list, which the plan's schema holds to that list",
	],
	[
		"apps/start/src/desk/plan/NodePeek.tsx",
		"node.id",
		"a host node id inside a `task:<id>` board ref (a link address, not text)",
	],
	[
		"apps/start/src/desk/plan/PlanFind.tsx",
		"id",
		"the combobox's own React useId(): DOM ids for aria-controls and focus, never data",
	],
	[
		"apps/start/src/desk/plan/PlanScreen.tsx",
		/^(CSS\.escape\(id\)|n\.id)$/,
		"a host node id used as a DOM selector (escaped) or a React key, never drawn as text",
	],
	[
		"apps/start/src/desk/plan/RouteSvg.tsx",
		/^(id|clip|useId\(\)\.replace\(\/\[\^a-z0-9\]\/gi, ""\))$/,
		"the SVG clip path's generated DOM id (React useId, letters and digits only) and its url() reference",
	],
	[
		"apps/start/src/desk/plan/RouteSvg.tsx",
		/^(a|p)\.(x|y)( [+-] \d+)?$/,
		"layout coordinates (numbers) inside SVG path data and transforms",
	],
	[
		"apps/start/src/desk/lead/aboutLabel.ts",
		"said(title, TITLE_CHARS)",
		"`said` is quoteData inside curly quotes: sanitised, guarded, capped and with no quote mark of its own, so a title cannot close its frame",
	],
	[
		"apps/start/src/desk/plan/AskAbout.tsx",
		"said(name)",
		"`said` is quoteData inside curly quotes (see aboutLabel.ts); the quoted name is only in an aria-label",
	],
	[
		"apps/start/src/desk/lead/aboutLabel.ts",
		"parsed.id",
		"after parseAboutRef the id of a decision is a safe integer; the only id this file draws, in 'decision 12'. Task, run and group ids are never drawn",
	],
	[
		"apps/start/src/desk/lead/screenTurn.ts",
		"c.id",
		"a citation's id composed into a `kind:id` ref that parseAboutRef must accept before anything uses it; never drawn",
	],
	[
		"apps/start/src/desk/lead/chatRows.ts",
		/^(c\.id|turn\.id)$/,
		"a citation's id composed into a `kind:id` ref compared with a span's ref and parsed by parseAboutRef, and a React key; never drawn",
	],
	[
		"apps/start/src/desk/plan/pointing.ts",
		"id",
		"a plan node's host id composed into `task:<id>`, a ref that every consumer parses (parseAboutRef) before use; never drawn",
	],
	[
		"apps/start/src/desk/plan/NowRow.tsx",
		"run.taskId",
		"a host task id composed into `task:<id>` for AskAbout, which parses it (parseAboutRef) and draws nothing for an invalid one; never drawn",
	],
	[
		"apps/start/src/desk/plan/testing.ts",
		"id",
		"test builders: a node id inside a fixture's fold id and run id; never rendered by the app",
	],

	// ---- the task screen (apps/start/src/desk/screens/task): every agent-written string goes through data.tsx (quoteData) ----
	[
		"apps/start/src/desk/screens/task/taskView.ts",
		'dataLabel(status, 40) || "another column"',
		"statusPhrase: a custom column's name, through the shared sanitizer, set inside quotation marks; a known status is the host's word",
	],
	[
		"apps/start/src/desk/screens/task/taskView.ts",
		'dataLabel(task.id, 60) || "card"',
		"the board's own card id, through the shared sanitizer, in the head's kicker",
	],
	[
		"apps/start/src/desk/screens/task/TaskScreen.tsx",
		/^dataLabel\((p\.title|e\.title|l), \d+\)( \|\| (p|e)\.id)?$/,
		"each is the shared sanitizer's output, set inside real quotation marks: an aria-label ('Open “…”') or a label in the meta line",
	],
	[
		"apps/start/src/desk/screens/task/TaskScreen.tsx",
		"task.id",
		"the card's own id inside a `task:<id>` node ref (a link address and the about-chip's grammar), never drawn as a sentence",
	],

	// ---- lead.task (packages/daemon/src/lead/task.ts) ----
	[
		"packages/daemon/src/lead/task.ts",
		"cut.trimEnd()",
		"u() only shortens text that every caller has already sanitised (sanitizeLabel, sanitizeData, quoteData, clip) so it fits the schema's UTF-16 caps",
	],
	[
		"packages/daemon/src/lead/task.ts",
		"rc.text",
		"the text renderClaim itself returns: the strong word (only with a host backing) or its weakened form",
	],
	[
		"packages/daemon/src/lead/task.ts",
		/^(newestLive\.id|i\.verify\.runId|i\.cancelledLanding\.runId|r\.id)$/,
		"run ids from the run table inside a `run:<id>` ref, which fact() drops unless NODE_REF accepts it",
	],

	// ---- lead.spend (packages/daemon/src/lead/spend.ts, spend-source.ts) ----
	[
		"packages/daemon/src/lead/spend.ts",
		/^(r|t|a|b)\.(taskId|accountKey)$/,
		"Map keys joining a desk name and a card id (or a provider key) with a NUL to tell cards of two desks apart; never drawn: the labels that are drawn come out of quoteData/sanitizeData in buildSpend",
	],
	[
		"packages/daemon/src/lead/spend-source.ts",
		/^(spendLedger\.(taskId|source)|r\.source|kind|r\.accountKey|p\.src\.name|id)$/,
		"a SQL column reference, or a Map key made from ledger fields and a desk name joined with a NUL: grouping keys inside the reader, never drawn; buildSpend sanitises every label it sends",
	],
	[
		"apps/start/src/desk/screens/spend/SpendScreen.tsx",
		/^(a\.key|t\.taskId|r\.runId)$/,
		"React `key` attributes (a row's identity in its list): never drawn, never in a sentence; the label of each row goes through dataLabel/dataTitle into a quote frame",
	],

	// ---- the change views: none of these is drawn as text ----
	[
		"apps/start/src/components/Raw.tsx",
		'className ?? ""',
		"a CSS class list the caller wrote",
	],
	[
		"apps/start/src/features/review/ChangeFiles.tsx",
		'files.map((f) => f.key).join(",")',
		"the identity of an acknowledgement (hex keys), compared and never drawn",
	],
	[
		"apps/start/src/features/review/DiffView.tsx",
		/^(row\.(oldLine|newLine) \?\? "-"|row\.kind|line)$/,
		"React keys and a line number in a button's label: numbers and host words",
	],
	[
		"apps/start/src/features/files/FileDiffView.tsx",
		/^(row\.(oldLine|newLine) \?\? "-"|row\.kind)$/,
		"React keys made of line numbers and a host word",
	],
	[
		"apps/start/src/features/review/ReviewPage.tsx",
		"activeFile.key",
		"a React key: the hex of a path's bytes",
	],
	[
		"apps/start/src/features/review/ReviewPage.tsx",
		/^(showRaw\(f\.(oldPath|path)\)|name)$/,
		"the file picker's line, an option that holds only text: the host's written-out names through showRaw again (the same text a second time), each between quotation marks",
	],
	[
		"apps/start/src/features/tasks/CloseUnmerged.tsx",
		/^(target|facts\.commits|facts\.commits === 1 \? " that is" : "s that are")$/,
		"the branch name after quoteData, a count, and a choice of the host's own words",
	],
	[
		"apps/start/src/features/triggers/ArmReview.tsx",
		/^(row\.kind|row\.(oldLine|newLine) \?\? 0|key)$/,
		"React keys made of line numbers and a host word",
	],
	[
		"apps/start/src/features/review/VerdictHistory.tsx",
		/^q\.data\.(round|maxRounds)$/,
		"two counts in the panel's title",
	],
	[
		"apps/start/src/features/inspector/GroupCompare.tsx",
		/^(group\.taskId|a\.runId|attempt\.runId)$/,
		"host ids inside node refs and test ids, never in a sentence",
	],
];

describe("no unreviewed text interpolation in the lead's code", () => {
	const hits = scan();
	const reviewed = (h: Hit) =>
		REVIEWED.find(
			([file, expr]) =>
				h.file.startsWith(file) &&
				// A check's own words are never waved through by a pattern.
				(typeof expr === "string"
					? h.expr === expr
					: !h.expr.startsWith("value: ") && expr.test(h.expr)),
		);

	test("every interpolation of a text-like value is reviewed", () => {
		const open = hits
			.filter((h) => !reviewed(h))
			.map((h) => `${h.file}: ${h.expr}`);
		expect(open).toEqual([]);
	});

	test("every reviewed entry still matches something (the list does not rot)", () => {
		const stale = REVIEWED.filter(
			([file, expr]) =>
				!hits.some(
					(h) =>
						h.file.startsWith(file) &&
						(typeof expr === "string" ? h.expr === expr : expr.test(h.expr)),
				),
		).map(([file, expr]) => `${file}: ${String(expr)}`);
		expect(stale).toEqual([]);
	});

	test("the scan reads the three trees", () => {
		expect(hits.length).toBeGreaterThan(40);
		expect(new Set(hits.map((h) => h.file.split("/")[0]))).toEqual(
			new Set(["packages", "apps"]),
		);
	});

	test("it catches what it exists to catch", () => {
		// A fixture of the very bug of round two: a title interpolated inside quotes with no sanitizer.
		const D = "$";
		const bad = `const t = \`has a question about \u201C${D}{taskTitle}\u201D\`;`;
		const found = [...bad.matchAll(/\$\{((?:[^{}]|\{[^{}]*\})*)\}/g)].filter(
			(e) => named(e[1] ?? "") && !SAFE.test((e[1] ?? "").trim()),
		);
		expect(found.length).toBe(1);
		const ok = `const t = \`has a question about \u201C${D}{quoteData(taskTitle, 60)}\u201D\`;`;
		expect(
			[...ok.matchAll(/\$\{((?:[^{}]|\{[^{}]*\})*)\}/g)].filter(
				(e) => named(e[1] ?? "") && !SAFE.test((e[1] ?? "").trim()),
			).length,
		).toBe(0);
	});
});

describe("the scan sees an alias, an unknown field, a join and a bare variable", () => {
	const D = "$";
	const hit = (src: string) => scanText("fixture.ts", src).length;
	test("what it must catch", () => {
		expect(
			hit(`const s = item.detail;\nconst t = \`x ${D}{s}\`;`),
		).toBeGreaterThan(0);
		expect(hit(`const t = \`x ${D}{args.x}\`;`)).toBeGreaterThan(0);
		expect(hit(`const t = \`x ${D}{String(args.title)}\`;`)).toBeGreaterThan(0);
		expect(hit(`const t = \`x ${D}{item.title}\`;`)).toBeGreaterThan(0);
		expect(hit(`const t = "Task: " + item.title;`)).toBeGreaterThan(0);
		expect(hit(`const t = \`x ${D}{facts.whatever}\`;`)).toBeGreaterThan(0);
	});
	/*
	 * The pause note's two uses of the sanitizer, each taken out of the real
	 * source: the scan must say so. (Its condition reads `===`, which once hid
	 * the whole assignment.)
	 */
	test("the pause note's budget name without the sanitizer, as a ternary or not", () => {
		const file = "packages/daemon/src/lead/spend-pause-card.ts";
		const real = readFileSync(join(ROOT, file), "utf8");
		const clean = scanText(file, real).map((h) => h.expr);
		const raw = real.replace("h.budgetName(p.key)", "p.key");
		expect(raw).not.toBe(real);
		const added = scanText(file, raw)
			.map((h) => h.expr)
			.filter((e) => !clean.includes(e));
		expect(added).toContain("named");
		expect(
			hit(
				`const s = a === 1\n\t? null\n\t: item.title;\nconst t = \`x ${D}{s}\`;`,
			),
		).toBe(1);
		expect(
			hit(`const s = a === 1 ? "one" : "more";\nconst t = \`x ${D}{s}\`;`),
		).toBe(0);
	});
	test("what it must let through", () => {
		expect(hit(`const t = \`x ${D}{quoteData(args.x, 40)}\`;`)).toBe(0);
		expect(hit(`const n = items.length;\nconst t = \`x ${D}{n}\`;`)).toBe(0);
		expect(hit(`const t = \`x ${D}{count} things\`;`)).toBe(0);
	});
});

describe("every mutation on the desk says its own failure", () => {
	const files = walk(join(ROOT, "apps/start/src/desk")).map(
		(f) => [relative(ROOT, f), readFileSync(f, "utf8")] as const,
	);
	test("each mutationOptions call opts out of the app's red toast", () => {
		const open: string[] = [];
		for (const [file, text] of files) {
			for (const m of text.matchAll(/\.mutationOptions\(/g)) {
				const after = text.slice(m.index, (m.index ?? 0) + 260);
				if (!/toast:\s*false|NO_TOAST|\.\.\.said/.test(after)) open.push(file);
			}
		}
		expect(open).toEqual([]);
	});
	test("nothing on the desk prints a server message through humanizeError", () => {
		const users = files
			.filter(([, text]) => /\bhumanizeError\b/.test(text))
			.map(([file]) => file);
		expect(users).toEqual([]);
	});
});

describe("the scan covers the run page's completion steps", () => {
	const file = "apps/start/src/features/transcript/RunJournal.tsx";
	test("a step's record without the sanitizer in its tooltip is caught", () => {
		const real = readFileSync(join(ROOT, file), "utf8");
		const clean = scanText(file, real).map((h) => h.expr);
		const raw = real.replace(
			"quoteData(raw, RECORD_MAX) || ",
			"step.error ?? ",
		);
		expect(raw).not.toBe(real);
		const hole = (name: string) => ["$", `{s.${name}}`].join("");
		const added = scanText(file, raw.replace(hole("record"), hole("error")))
			.map((h) => h.expr)
			.filter((e) => !clean.includes(e));
		expect(added).toContain("s.error");
	});
});

describe("the scan covers the conversation", () => {
	test("the thread's files are inside the scanned trees, so moving one cannot take it out of the guard", () => {
		const files = [
			"apps/start/src/desk/lead/Conversation.tsx",
			"apps/start/src/desk/lead/Talk.tsx",
			"apps/start/src/desk/lead/chatRows.ts",
			"apps/start/src/desk/lead/citationLink.ts",
			"apps/start/src/desk/lead/answerBadges.ts",
			"apps/start/src/desk/lead/quickReplies.ts",
			"apps/start/src/desk/lead/deskError.ts",
			"apps/start/src/desk/lead/receiptStore.ts",
			"apps/start/src/desk/lead/talkRules.ts",
			"apps/start/src/desk/lead/useChat.ts",
			"apps/start/src/desk/lead/directions.ts",
			"apps/start/src/desk/lead/testing.ts",
			"apps/start/src/desk/ui/follow.ts",
			"apps/start/src/desk/ui/VirtualList.tsx",
		];
		const scanned = DIRS.flatMap((d) => walk(join(ROOT, d))).map((f) =>
			relative(ROOT, f),
		);
		for (const f of files) expect(scanned).toContain(f);
	});
});

describe("what a path refusal is about reaches a screen only through a quote frame", () => {
	/** The only code that may read a refusal's raw values, and how it frames them. */
	const READERS = new Map([
		["packages/board-core/src/confined.ts", "builds them"],
		["packages/board-core/src/refusal-text.ts", "`quoted` frames each"],
		[
			"packages/board-core/src/repository-path.ts",
			"copies them whole into the same refusal, reworded for what it was found on (a check root, a recorded folder, the file it is written in); shows none",
		],
		["packages/daemon/src/refusal-view.ts", "`quoteData` on each"],
		[
			"packages/daemon/src/desk-notices.ts",
			"groups notices and finds their project by them; shows them only as `refusalView` gives them",
		],
	]);
	const READS =
		/\.facts(\?)?\.(root|path|link|target|branch|said)\b|\.facts\b(?!\s*[:=(])/;

	const CARD_WORDS = ["packages/daemon/src/inbox.ts"];

	test("no other source file reads them", () => {
		const trees = [
			"packages/board-core/src",
			"packages/board/src",
			"packages/daemon/src",
			"packages/api/src",
			"apps/start/src",
		];
		const open: string[] = [];
		const seen = new Set<string>();
		for (const file of trees.flatMap((d) => walk(join(ROOT, d)))) {
			const name = relative(ROOT, file);
			const text = readFileSync(file, "utf8");
			const framed =
				/MFW_REFUSED_PATH|RefusedPathError|isRefusedPath|MFW_BOARD_CONFIG|BoardConfigError|StatusMapError|FRAMED_ERRORS/;
			// Where a card's words are built, a read counts whatever the file names.
			if (!framed.test(text) && !CARD_WORDS.includes(name)) {
				continue;
			}
			if (!READS.test(text)) continue;
			seen.add(name);
			if (!READERS.has(name)) open.push(name);
		}
		expect(open).toEqual([]);
		expect(seen.has("packages/daemon/src/refusal-view.ts")).toBe(true);
	});

	test("it sees a raw value put into a sentence", () => {
		const D = "$";
		expect(READS.test(`\`no: ${D}{e.facts.target}\``)).toBe(true);
		expect(READS.test("say(error.facts?.path)")).toBe(true);
		expect(READS.test("return e.facts;")).toBe(true);
		expect(READS.test("facts: { path: name },")).toBe(false);
	});
});
