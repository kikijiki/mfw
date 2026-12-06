/**
 * Every sentence in product source, the scripts under `tools/` and the public
 * docs that speaks of deleting a Pod, or of taking what is needed off one, outside the one judge
 * (`runpod-held.ts`, whose own sentences its test holds to the rules over every
 * case). A new or changed one fails here until it is listed with its kind, so
 * none is added without someone asking whether the run it is about could still
 * be working.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import ts from "typescript";

// ---- finding the sentences ----
// Source is read with the TypeScript parser, so a sentence split over `+`, a
// template or JSX text is found whole.

const REPO = resolve(import.meta.dir, "../../../..");
/** The one judge: its sentences are held to the rules by its own test. */
const JUDGE = "packages/daemon/src/runpod-held.ts";

const VERB =
	/\b(delet\w*|terminat\w*|remov\w*|destroy\w*|dispos\w*|discard\w*|get rid|tear\w* down|torn down|clean\w*[ -]?up|cleanup)\b/i;
/** What a Pod goes by, or the money one costs. */
const THING =
	/\b(pods?|volumes?|runpod|provider console|remote machine|rented|billing|bills?|costing|costs? money)\b/i;
const TAKE = /\b(take|get|save|copy) (what|anything) you (need|want)\b/i;
const OTHER = /\brunpodctl\b|\b(remov|delet)\w* (the|this|its) machine\b/i;

const speaksOfDeleting = (text: string): boolean =>
	TAKE.test(text) || OTHER.test(text) || (VERB.test(text) && THING.test(text));

interface Sentence {
	file: string;
	text: string;
}

const flat = (text: string) => text.replace(/\s+/g, " ").trim();

function sourceSentences(file: string, source: string): string[] {
	const parsed = ts.createSourceFile(
		file,
		source,
		ts.ScriptTarget.Latest,
		true,
		file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
	);
	/** The text a node writes; a value it puts in is shown by its name. */
	const textOf = (node: ts.Node): string | null => {
		if (ts.isStringLiteralLike(node)) return node.text;
		if (ts.isTemplateExpression(node))
			return (
				node.head.text +
				node.templateSpans
					.map(
						(span) =>
							`${textOf(span.expression) ?? `{${ts.isIdentifier(span.expression) ? span.expression.text : "…"}}`}${span.literal.text}`,
					)
					.join("")
			);
		if (
			ts.isBinaryExpression(node) &&
			node.operatorToken.kind === ts.SyntaxKind.PlusToken
		) {
			const left = textOf(node.left);
			const right = textOf(node.right);
			return left === null && right === null
				? null
				: `${left ?? "…"}${right ?? "…"}`;
		}
		if (ts.isParenthesizedExpression(node)) return textOf(node.expression);
		return null;
	};
	const found: string[] = [];
	const keep = (text: string) => {
		// A single word is a name in code, not a sentence.
		if (/\s/.test(flat(text)) && speaksOfDeleting(text)) found.push(flat(text));
	};
	const visit = (node: ts.Node) => {
		if (ts.isJsxText(node)) return keep(node.text);
		const text = textOf(node);
		if (text === null) return void ts.forEachChild(node, visit);
		keep(text);
		// A template's values may hold sentences of their own.
		if (ts.isTemplateExpression(node))
			for (const span of node.templateSpans)
				ts.forEachChild(span.expression, visit);
	};
	visit(parsed);
	return found;
}

/** A document's sentences: paragraphs, list items and table rows, then cut. */
function documentSentences(source: string): string[] {
	const blocks: string[] = [];
	let block = "";
	let fenced = false;
	const close = () => {
		if (block) blocks.push(block);
		block = "";
	};
	for (const line of source.split("\n")) {
		if (line.startsWith("```")) {
			fenced = !fenced;
			close();
			continue;
		}
		if (fenced || /^\s*$/.test(line)) {
			close();
			if (fenced) blocks.push(line);
			continue;
		}
		if (/^\s*([-*|#]|\d+\.)\s*/.test(line)) close();
		block = block ? `${block} ${line.trim()}` : line.trim();
	}
	close();
	return blocks
		.flatMap((text) => flat(text).split(/(?<=[.!?]\**)\s+(?=[A-Z*`(["|])/))
		.filter(speaksOfDeleting);
}

/** The sentences of one file's text that speak of it, by the kind of file. */
const sentencesOf = (file: string, source: string): string[] =>
	file.endsWith(".md")
		? documentSentences(source)
		: sourceSentences(file, source);

async function podDeleteSentences(): Promise<Sentence[]> {
	const out: Sentence[] = [];
	for (const pattern of [
		"packages/*/src/**/*.{ts,tsx}",
		"apps/start/src/**/*.{ts,tsx}",
		// What the scripts print is read by whoever runs them.
		"tools/**/*.ts",
		"docs/**/*.md",
		"README.md",
	]) {
		for await (const file of new Bun.Glob(pattern).scan({ cwd: REPO })) {
			if (/\.test\.|\/test\/|node_modules|\/testing\.ts$/.test(file)) continue;
			if (file === JUDGE) continue;
			const source = readFileSync(join(REPO, file), "utf8");
			for (const text of sentencesOf(file, source)) out.push({ file, text });
		}
	}
	return out.sort(
		(a, b) => a.file.localeCompare(b.file) || a.text.localeCompare(b.text),
	);
}

// ---- what is listed ----

type Kind =
	/** Advises deleting, or gives a way to: it names what that destroys. */
	| "warned"
	/** A command to copy. The note that shows it warns (remote-commands.test.ts). */
	| "command"
	/** What the owner presses to say what they have already done. */
	| "confirmation"
	/** A heading or a name for an action. Advises nothing. */
	| "label"
	/** What happened, is, or will not be done. Advises nothing. */
	| "fact"
	/** About something that is not a Pod. */
	| "other";

const LISTED: Record<string, Partial<Record<Kind, readonly string[]>>> = {
	"README.md": {
		fact: [
			"A RunPod Pod it still has is not deleted, even past its limits, and while one is running no new Pod is rented for any project.",
		],
	},
	"apps/start/src/desk/shell/StartingScreen.tsx": {
		fact: [
			"A RunPod Pod it still has is not deleted, even past its limits, so RunPod goes on charging for it. While one is running, I rent no new Pod for any project.",
		],
	},
	"apps/start/src/features/runpod/RunPodGlobalPage.tsx": {
		warned: [
			"MFW created this Pod. Terminating destroys the Pod and everything on it.",
			"MFW will check the live account again, confirm it created this Pod, terminate only this Pod, and verify that it is gone. Terminating destroys the Pod and everything on it.",
		],
		label: [
			"Live Pods, spend, account checks, and cleanup",
			"Pods awaiting cleanup",
			"Terminate owned RunPod Pod",
		],
		fact: [
			"A RunPod Pod deletion lifecycle transition was recorded.",
			"An operator-confirmed owned Pod cleanup was requested.",
			"Operator terminated owned Pod from live inventory",
			"Pod terminated and no longer present",
		],
	},
	"apps/start/src/features/runpod/runpodPresentation.ts": {
		fact: ["Pod termination still needs confirmation"],
	},
	"apps/start/src/features/settings/RunPodSettingsPanel.tsx": {
		other: ["Remove RunPod API key", "RunPod API key removed"],
	},
	"apps/start/src/routes.tsx": {
		label: [
			"Operations-only RunPod inventory, spend, pause, reconciliation, ownership-safe cleanup, and health. Never resolves a project service or renders settings forms.",
		],
	},
	"docs/install.md": {
		warned: [
			"Remove what you no longer need from the Resources and RunPod pages, remembering that removing a Pod destroys whatever is on it (mfw refuses to delete one that may hold a run's only result).",
		],
		fact: [
			"Resources and RunPod Pods that the old path still holds stay as they are: mfw does not release, stop or delete them for the new project.",
		],
	},
	"docs/threat-model.md": {
		warned: [
			"A Pod mfw cannot reach cannot be stopped or collected this way: it stays, and **bills until you delete it at RunPod, past `maxRunSpend` too, and deleting it there destroys whatever has not come back**, with the hard caps not enforced against it.",
		],
		fact: [
			"The desk never says that removing a Pod would bring the account within a cap: what a listing leaves out, and what a Pod costs, can be other than it shows.",
			"No other Pod is deleted on its account: where only it puts the account over a cap, dispatch closes and the desk says why.",
			"A held Pod's run is asked to stop on it, and its note says the figure is an estimate; no Pod is deleted on it.",
			"**A Pod is not deleted while a run's result may be only on it.**",
			"**The RunPod account's hard caps can cost you a healthy Pod.** mfw deletes only Pods it may delete.",
			"A Pod whose project cannot attach is not deleted by anything automatic; only your own confirmed cleanup removes it, and only where the account records no result.",
			"A record naming no path grants nothing and is never used to stop, delete or adopt a Pod | `packages/daemon/src/project-binding.ts`, `packages/daemon/test/project-identity.test.ts`, `shared-identity-upgrade.test.ts`, `packages/daemon/test/runpod-unbound.test.ts` |",
			"A RunPod Pod's cleanup record is filed only against a host lease of the Pod's own project, never one found by run id alone.",
			"A stop that arrives is followed by bringing the result back and deleting the Pod.",
			"Advice to delete or remove a Pod, and a command that deletes one, say what that destroys: the judge's own sentences are checked over every case, and every other sentence that a test finds in the source, the scripts and these documents is listed and checked.",
			"It finds them by their words, such as delete, terminate, remove or destroy said of a Pod or its billing, so it does not catch one worded some other way (`apps/start/src/server/pod-delete-words.test.ts`).",
			"Every delete mfw makes goes through that record: a run's own teardown, stopped and orphaned Pods, runs and projects that are gone, the runtime, spend, price and Pod caps, and your own cleanup in mfw.",
			"If another owner's Pods (ones mfw leaves alone, for example because no attached project owns them or their price is not mfw's to act on) put the account over its Pod count or hourly price, mfw deletes its own newest Pod that holds no result, even one that is working, until the account is within the caps or none of those are left.",
			"Its SSH key is never removed while its result is held, and a Pod that is listed again is taken back.",
			"The desk then says which Pod it deleted, when, and why, for seven days or until you dismiss the note; it does the same for every other delete mfw makes outside a run's own end and your own cleanup, which the run's record and your click already say.",
			"The RunPod page offers no delete for any Pod a result may be on, a healthy run's included.",
		],
	},
	"packages/daemon/src/doctor/run.ts": {
		other: [
			"each is a folder under {…}/workspaces whose mfw-workspace.json has keptAt; take what you need from its tree folder, then delete the folder yourself",
		],
	},
	"packages/daemon/src/finalize/step-runner.ts": {
		fact: [
			"When the run was parked, mfw had not deleted its Pod. How the Pod stands now is said on the project's desk, on Home and on the RunPod page.",
		],
	},
	"packages/daemon/src/host-notes.ts": {
		warned: [
			"Command that deletes its Pod and what is on it, to run yourself",
			"No attached project and repository owns {…} RunPod Pod(s), so mfw will not stop, delete or take them over, and offers no command that would. They may be running and costing money. Remote dispatch to RunPod stays closed while they exist. Look at each in the RunPod console. {LOOK_BEFORE_REMOVING}{…}",
			"The command below deletes the run's Pod. {DESTROYS}",
		],
		command: ["runpodctl pod delete {podId}"],
		label: ["Deleted Pod and why"],
		fact: [
			"mfw deleted a RunPod Pod of its own, other than at the end of its run. It may have been working normally: when another owner's Pods put the account over a cap, one of mfw's healthy Pods can be the one that goes. mfw does not delete a Pod while it knows that a run's result may be only on it.",
		],
	},
	"packages/daemon/src/inbox.ts": {
		fact: ["mfw deleted a RunPod Pod"],
	},
	"packages/daemon/src/lead/cards.ts": {
		confirmation: ["I removed the machine"],
		fact: [
			"Hides this note. It comes back if mfw deletes another Pod.",
			"It costs money until it is deleted. mfw is working on bringing the result back.",
			"mfw deleted a RunPod Pod",
			"They may be costing money. mfw will not stop, delete or take over a Pod it cannot tie to an attached project and its repository.",
		],
	},
	"packages/daemon/src/resources/builtin/runpod.ts": {
		fact: ["RunPod delete failed"],
	},
	"packages/daemon/src/resources/runpod-bridge.ts": {
		fact: ["only the RunPod account service deletes Pods"],
	},
	"packages/daemon/src/runpod-account-service.ts": {
		fact: [
			"a RunPod cleanup failed, so the account's hard caps are not being enforced until it succeeds",
			"a RunPod Pod mfw may not delete has no trustworthy price: the spend cap cannot be enforced in full",
			"An enabled RunPod account must be paused instead of discarding its ownership identity",
			"cleanup Pod identity changed ownership",
			"mfw will not delete this Pod: its project is not attached, so mfw cannot tell whether a run's result is only on it.",
			"new owned untracked RunPod Pods await the next cleanup pass",
			"RunPod cleanup confirmation is newer than the provider inventory",
			"RunPod cleanup has invalid durable ownership proof",
			"RunPod cleanup ownership changed unexpectedly",
			"RunPod cleanup ownership moved to a different Pod id",
			"RunPod cleanup record could not be closed yet",
			"RunPod cleanup refused because ownership is not proven",
			"RunPod cleanup refused because the live ownership identity changed",
			"RunPod cleanup remains pending absence proof",
			"RunPod cleanup requires a Pod id and reason",
			"RunPod cleanup requires explicit operator confirmation",
			"RunPod credential was removed",
			"RunPod delete refused because ownership proof failed",
			"RunPod delete target ownership is ambiguous",
			"RunPod deletion has not been confirmed absent",
			"RunPod is absent but SSH bootstrap cleanup is incomplete",
			"RunPod owned cleanup has not been confirmed absent",
			"RunPod SSH bootstrap cleanup target is not proven",
			"RunPod untracked cleanup refused because ownership proof changed",
			"RunPod's latest listing did not include this Pod, and a run's result may be only on it: mfw concludes nothing from one listing, and has not deleted it.",
			"the RunPod account is over its hard caps and the Pods left over are ones mfw may not delete: the caps are not being enforced",
		],
	},
	"packages/daemon/src/runpod-account-store.ts": {
		fact: ["RunPod cleanup {…} ownership changed unexpectedly"],
	},
	"packages/daemon/src/runpod-live-sweep.ts": {
		fact: ["Pod {…} holds a run's result and is not deleted"],
	},
};

/** Words that say what a delete takes with it. */
const NAMES_THE_LOSS =
	/destroys|everything on it|what is on it|\{DESTROYS\}|\{LOOK_BEFORE_REMOVING\}/;
/** Words that tell the reader to delete. */
const ADVISES =
	/\byou (can |may |must |should )?(delete|remove)\b|\bthen (delete|remove)\b|(take|get) what you need|\b(delete|remove) (it|them|the pods?) (at|in)\b|\brunpodctl\b|^(remove|delete|take|get)\b/i;

const listed: (Sentence & { kind: Kind })[] = Object.entries(LISTED).flatMap(
	([file, kinds]) =>
		(Object.entries(kinds) as [Kind, readonly string[]][]).flatMap(
			([kind, texts]) => texts.map((text) => ({ file, text, kind })),
		),
);
const key = (s: Sentence) => `${s.file}: ${s.text}`;

describe("sentences about deleting a Pod, outside the judge", () => {
	test("there is none that is not listed here with its kind, and none listed that is gone", async () => {
		const found = new Set((await podDeleteSentences()).map(key));
		const known = new Set(listed.map(key));
		expect({
			// Say it with the judge's wording, or list it here with its kind.
			new: [...found].filter((s) => !known.has(s)),
			gone: [...known].filter((s) => !found.has(s)),
		}).toEqual({ new: [], gone: [] });
	});

	test("each one that advises deleting, or shows how, names what is destroyed", () => {
		expect(
			listed
				.filter((s) => s.kind === "warned" && !NAMES_THE_LOSS.test(s.text))
				.map(key),
		).toEqual([]);
	});

	test("none listed as a fact or a label tells anyone to delete", () => {
		expect(
			listed
				.filter(
					(s) =>
						(s.kind === "fact" || s.kind === "label") && ADVISES.test(s.text),
				)
				.map(key),
		).toEqual([]);
	});

	test("the one command listed is the one the remote-run note warns of", () => {
		expect(listed.filter((s) => s.kind === "command").map(key)).toEqual([
			"packages/daemon/src/host-notes.ts: runpodctl pod delete {podId}",
		]);
	});
});

// Its sentences are checked as it gives them. This holds what is written in it
// as well, so that a string added there and used elsewhere is not missed.
test("the judge writes no advice to delete without what that destroys", () => {
	const written = sentencesOf(JUDGE, readFileSync(join(REPO, JUDGE), "utf8"));
	expect(written.length).toBeGreaterThan(10);
	expect(
		written.filter(
			(text) =>
				ADVISES.test(text) &&
				!NAMES_THE_LOSS.test(text) &&
				!text.includes("{TAKE_THEN_DELETE}"),
		),
	).toEqual([]);
});

// The list above is only as good as what is found.
describe("what is found", () => {
	test.each([
		[
			"a sentence split over a join",
			'const a = "mfw cannot go on; delete " + "it at RunPod.";',
		],
		[
			"a template with a value in it",
			["const a = `Pod $", "{id}: remove it when you are done with it.`;"].join(
				"",
			),
		],
		[
			"one that never says Pod",
			'const a = "Copy it, then take what you need and go.";',
		],
		[
			"one that names only what it costs",
			'const a = "It may be costing money until you remove it.";',
		],
		["a command to run", 'const a = "runpodctl remove pod abc";'],
		[
			"one inside a template's own value",
			["const a = `x $", '{over ? "Delete the Pod now." : ""} y`;'].join(""),
		],
	])("includes %s", (_what, source) => {
		expect(sentencesOf("a.ts", source)).not.toEqual([]);
	});

	test("includes the words between a page's tags", () => {
		expect(
			sentencesOf("a.tsx", "const a = <p>Delete the Pod in the console.</p>;"),
		).toEqual(["Delete the Pod in the console."]);
	});

	test("includes a document's sentence over its line breaks", () => {
		expect(
			sentencesOf(
				"a.md",
				"It bills until you\ndelete it at RunPod. Then what.",
			),
		).toEqual(["It bills until you delete it at RunPod."]);
	});
});
