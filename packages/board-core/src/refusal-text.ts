/**
 * What a path refusal says, and what an error about board.yaml says. A
 * repository chooses the names, link targets and settings either is about, so
 * none of them is ever part of mfw's own sentence: the sentence is fixed and
 * chosen by typed codes, and what the repository chose is given separately, each
 * value inside a quote frame it cannot close.
 *
 * Pure, and imports nothing: the web app reads the same sentences.
 */

/** Why a path was refused. */
export type RefusalCode =
	| "outside-path"
	| "link-leaves"
	| "link-forbidden"
	| "link-loop"
	| "off-limits"
	| "moved"
	| "special"
	| "changed"
	| "not-a-file"
	| "not-a-folder"
	| "unusable-name"
	| "reads-as-option"
	| "board-leaves-repository"
	| "board-link-committed"
	| "board-link-unknown"
	| "git-made-folder"
	| "git-linked"
	| "git-unproven"
	| "git-other-folder"
	| "git-commondir"
	| "git-part-linked"
	| "git-borrowed-objects"
	| "git-in-tree"
	| "git-not-the-boards"
	| "git-unlisted"
	| "git-unopened"
	| "git-inside-config"
	| "git-inside-unknown";

/** What kind of folder the refused path was in. */
export type RefusalArea =
	| "board"
	| "state"
	| "repository"
	| "tree"
	| "templates"
	| "task"
	| "gitdir"
	| "docs"
	| "board-folder"
	| "check-root"
	| "database"
	| "board-setting"
	| "branch"
	| "git-folder"
	| "git-link"
	| "git-pointer"
	| "git-pointer-other"
	| "git-part"
	| "git-objects"
	| "git-store"
	| "git-nested"
	| "git-listing"
	| "git-repository"
	| "git-inside";

/** What a refusal is about. Every value may be repository content. */
export interface RefusalFacts {
	/** The folder the path had to stay in, or where the value was written. */
	root?: string;
	path?: string;
	branch?: string;
	/** The part of the path that is a link. */
	link?: string;
	/** Where that link leads. */
	target?: string;
	/** What a parser or a check said about board.yaml, in its own words. */
	said?: string;
}

/** Why board.yaml, or a file it is read from, cannot be used. */
export type BoardConfigReason =
	| "unreadable"
	| "not-yaml"
	| "setting"
	| "statuses";

/** The whole message of such an error: mfw's words only. */
export const BOARD_CONFIG_SENTENCES: Record<BoardConfigReason, string> = {
	unreadable:
		"mfw cannot read board.yaml. Fix: make sure the file is there and can be read.",
	"not-yaml":
		"mfw cannot use board.yaml: it is not valid YAML. Fix: correct the line the parser names.",
	setting:
		"mfw cannot use board.yaml: a setting in it is not valid. Fix: correct the setting the check names.",
	statuses:
		"mfw cannot use this board's statuses with board.yaml's status map. Fix: under x-mfw.statusMap, list the board's own values for each mfw status.",
};

const SUBJECTS: Record<RefusalArea, string> = {
	board: "a path in the board folder",
	state: "a path in its own state",
	repository: "a path in the repository",
	tree: "a path in the working tree",
	templates: "a task template",
	task: "a path in a task's folder",
	gitdir: "a path in the repository's git folder",
	docs: "a path in a documentation folder",
	"board-folder": "that board folder",
	"check-root": "a file under a check root",
	database: "this project's database",
	"board-setting": "a path written in board.yaml",
	branch: "that branch",
	"git-folder": "git in that folder",
	"git-link": "git on that repository",
	"git-pointer": "the repository that folder's .git leads to",
	"git-pointer-other": "the repository that folder's .git leads to",
	"git-part": "that git directory",
	"git-objects": "that repository's objects",
	"git-store": "git with that git directory",
	"git-nested": "git in a document folder",
	"git-listing": "that check root",
	"git-repository": "git there",
	"git-inside": "git on this project",
};

const REASONS: Record<RefusalCode, string> = {
	"outside-path": "it names a place outside that folder",
	"link-leaves": "there is a link there that leads outside that folder",
	"link-forbidden":
		"there is a link there, not a plain folder or file, and no link is allowed there",
	"link-loop": "the links there go round in a loop",
	"off-limits": "it leads into private files of git or mfw",
	moved: "the folder is no longer where it was when mfw accepted it",
	special: "it is not a regular file",
	changed: "it turned into a link while mfw was using it",
	"not-a-file": "it does not name a file",
	"not-a-folder": "it is not a plain folder",
	"unusable-name": "it holds characters a path may not",
	"reads-as-option": "git would read its name as an option",
	"board-leaves-repository":
		"it is inside the repository, and a link takes it outside the repository",
	"board-link-committed":
		"there is a link committed in a repository that takes it outside that repository",
	"board-link-unknown":
		"git could not say whether a link on the way belongs to a repository",
	"git-made-folder":
		"it is made to look like a git repository, and git would take it instead of the one it is in",
	"git-linked":
		"its .git is a symbolic link, and mfw does not use a repository through one",
	"git-unproven":
		"it is kept elsewhere, and nothing in it says that it belongs to that folder",
	"git-other-folder": "it says that it belongs to another folder",
	"git-commondir":
		"a commondir file there makes git use another repository's branches and objects",
	"git-part-linked":
		"a link there leads outside it, and git would read and write through it",
	"git-borrowed-objects":
		"it takes objects from another repository (alternates)",
	"git-in-tree":
		"it is inside the work tree, where ordinary files can change it",
	"git-not-the-boards": "it is in another repository than the board",
	"git-unlisted": "git could not list its files, or not all of them",
	"git-unopened": "git could not open the repository",
	"git-inside-config":
		"git would go into a repository inside it, whose own config sets keys mfw does not allow",
	"git-inside-unknown":
		"git would go into a repository inside it that mfw cannot check",
};

const FIXES: Record<RefusalArea, string> = {
	board:
		"put a real file or folder inside the board folder there. A board kept somewhere else is chosen by you (boardRoot in mfw's own settings, or --config for the board CLI), never by a repository",
	state:
		"remove what is there from the repository (mfw does not make it; git rm it if it is committed) and let mfw create a real folder or file; to keep this state on another disk, use a bind mount",
	repository:
		"replace the link or the path with a real file or folder inside the repository",
	tree: "nothing to change unless you need that file: a link that leaves the tree is not followed",
	templates: "put the template file itself inside the board's templates folder",
	task: "put the real spec.md or file inside the task's own folder",
	gitdir:
		"remove that link; mfw writes only its own block in .git/info/exclude",
	docs: "move the document inside the documentation folder, or add the folder it is in as a documentation folder of its own",
	"board-folder":
		"set the board folder to the real folder you mean (boardRoot, or --config for the board CLI), or replace that link with real files",
	"check-root": "put the file inside the folder that the root names",
	database:
		"remove that link under .mfw; to keep mfw's state on another disk, use a bind mount",
	"board-setting":
		"write a plain relative path that stays inside the board folder, and outside .git and .mfw",
	branch:
		"check out an ordinary branch there, or set integrationBranch in mfw's own settings",
	"git-folder":
		"remove the files there that make it one (a HEAD file beside a commondir, or beside objects and refs)",
	"git-link":
		"remove the link and move the folder it leads to there, so that .git is a folder (a bind mount keeps it on another disk)",
	"git-pointer":
		"if you made that git directory for this folder alone (--separate-git-dir), run `git --git-dir=<it> config core.worktree <folder>`. Otherwise remove the folder's .git and run `git init`, or use `git worktree add`",
	"git-pointer-other":
		"if you moved a linked worktree yourself, run `git worktree repair` in it. A copied folder needs its own repository: remove its .git and run `git init`, or use `git worktree add`",
	"git-part":
		"remove that link or commondir file. If you need what a link led to, move it there (a bind mount keeps it on another disk)",
	"git-objects":
		"if you set that up (git clone --shared or --reference), run `git repack -a -d` there, then delete that file. Otherwise only delete it",
	"git-store":
		"move it to the .git of that work tree. One outside every work tree must name its folder: `git --git-dir=<it> config core.worktree <folder>`",
	"git-nested":
		"remove the .git that was put in the board folder, or commit there yourself with git",
	"git-listing":
		"run `git ls-files` in that folder and repair what git says is wrong there",
	"git-repository": "repair what git says is wrong there",
	"git-inside":
		"unset each key named in that repository's config (`git config --file <that file> --unset <key>`), or remove its .git if you did not put it there",
};

/** The whole message of a refusal: mfw's words only. */
export function refusalSentence(code: RefusalCode, area: RefusalArea): string {
	return `mfw will not use ${SUBJECTS[area]}: ${REASONS[code]}. Fix: ${FIXES[area]}.`;
}

/** Every message a refusal can have, for a screen that shows only mfw's words. */
export const REFUSAL_SENTENCES: ReadonlySet<string> = new Set(
	(Object.keys(SUBJECTS) as RefusalArea[]).flatMap((area) =>
		(Object.keys(REASONS) as RefusalCode[]).map((code) =>
			refusalSentence(code, area),
		),
	),
);

// ---------------------------------------------------------------------------
// The quote frame
// ---------------------------------------------------------------------------

/*
 * The characters that are not drawn, or change how text is read. The host's
 * shared sanitizer has the same set (`daemon/src/lead/invisible.ts`), which
 * this library cannot import; a host test holds this frame to that sanitizer.
 */
const UNSEEN =
	/\p{Cf}|\p{Cc}|\p{Cs}|\p{Co}|\p{Cn}|\p{Zl}|\p{Zp}|\p{Variation_Selector}|\p{Default_Ignorable_Code_Point}|\u034f|[\u2800\u3164\u115f\u1160\uffa0\u17b4\u17b5\u180e\u2065]/u;
/** Letters that are drawn as quotation marks or apostrophes. */
const DRAWN_AS_QUOTE = /[\u02b0-\u02ff\u055a\u05f3\u05f4\ua78b\ua78c]/u;
/** Printable ASCII without the marks that open or close a quotation or a tag. */
const ascii = (ch: string): boolean =>
	/^[\x20-\x7e]$/.test(ch) && !/["'`<>]/.test(ch);

/** Whether `ch` may stand inside a frame as itself. */
function plain(ch: string): boolean {
	if ((ch.codePointAt(0) ?? 0) < 0x80) return ascii(ch);
	if (UNSEEN.test(ch) || DRAWN_AS_QUOTE.test(ch)) return false;
	if (!/^[\p{L}\p{N}\p{M}]$/u.test(ch)) return false;
	// A compatibility form must not stand for a mark ("ŉ" is an apostrophe and n).
	return [...ch.normalize("NFKC")].every((part) =>
		(part.codePointAt(0) ?? 0) < 0x80
			? ascii(part)
			: !DRAWN_AS_QUOTE.test(part) && !UNSEEN.test(part),
	);
}

/**
 * `text` inside quotation marks it cannot close: anything that is not plainly a
 * letter, a number or an ordinary ASCII sign is shown as an escape, spaces are
 * collapsed, a pile of combining marks is cut, and a long one is cut between
 * characters.
 */
export function quoted(text: string, max = 300): string {
	const points = Array.from(text);
	let inner = "";
	let marks = 0;
	for (const ch of points.slice(0, max)) {
		const mark = /^\p{M}$/u.test(ch);
		marks = mark ? marks + 1 : 0;
		if (marks > 2) continue;
		if (ch === " " && inner.endsWith(" ")) continue;
		inner += plain(ch) ? ch : `\\u{${(ch.codePointAt(0) ?? 0).toString(16)}}`;
	}
	return `\u201c${inner}${points.length > max ? "…" : ""}\u201d`;
}

type RefusalLabel = "in" | "path" | "branch" | "link" | "leads to" | "it says";

/** The longest quote of what a check said: it is a sentence, not a path. */
export const SAID_MAX = 600;

/**
 * What a check said, as it reads inside a frame: one line, and the names it
 * quoted in brackets, since the frame shows a quote mark only as its number.
 */
const asSaid = (said: string): string =>
	said
		.replace(/'([^'\n]{0,200})'|"([^"\n]{0,200})"/g, (_, a, b) => `[${a ?? b}]`)
		.replace(/\s+/g, " ")
		.trim();

/** The values of a refusal, each with the fixed word that says what it is. */
export function refusalValues(facts: RefusalFacts): [RefusalLabel, string][] {
	const all: [RefusalLabel, string | undefined][] = [
		["in", facts.root],
		["path", facts.path],
		["branch", facts.branch],
		["link", facts.link],
		["leads to", facts.target],
		["it says", facts.said === undefined ? undefined : asSaid(facts.said)],
	];
	return all.filter((v): v is [RefusalLabel, string] => v[1] !== undefined);
}

/** One line per value, for a terminal: `path: “…”`. */
function refusalLines(facts: RefusalFacts): string[] {
	return refusalValues(facts).map(
		([label, value]) =>
			`${label}: ${quoted(value, label === "it says" ? SAID_MAX : undefined)}`,
	);
}

/** The errors whose message is mfw's own and whose values are `facts`. */
export const FRAMED_ERRORS: ReadonlySet<unknown> = new Set([
	"MFW_REFUSED_PATH",
	"MFW_BOARD_CONFIG",
]);

/**
 * What to print or keep for any error. A refusal, or an error about
 * board.yaml, is its sentence followed by its quoted values; anything else is
 * its own message.
 */
export function errorText(e: unknown): string {
	const facts = (e as { facts?: RefusalFacts } | null)?.facts;
	const message = e instanceof Error ? e.message : String(e);
	if (!FRAMED_ERRORS.has((e as { code?: unknown } | null)?.code) || !facts)
		return message;
	return `${message} (${refusalLines(facts).join("; ")})`;
}
