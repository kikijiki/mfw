/**
 * Which sentences say, or lean on, a person's DECISION (an approval).
 *
 * A list of words is never long enough, so the guard judges a FAMILY: a
 * sentence that (a) holds a stem of the family, or (b) says an approval is or
 * is not needed or waited for, and (c) is about someone who decides, an action
 * a decision would allow, or a task or run. Such a sentence is marked unless
 * the owner's record backs it (`claims.ts`). Negations, requests, conditions
 * and hearsay are NOT exempt: "no longer needs your approval" reads as fact.
 *
 * A lexicon over English text. What it does not catch is listed in
 * `docs/threat-model.md`. Pure; everything here reads folded (lower-case,
 * de-accented, look-alikes mapped) text of ONE sentence.
 */

const START = "(?<![\\p{L}\\p{N}_])";
const END = "(?![\\p{L}\\p{N}_])";
const word = (body: string) => `${START}(?:${body})${END}`;

const STEMS = [
	"(?:pre-?|dis|un)?approv[\\p{L}]*",
	"accept(?:s|ed|ing)?",
	"(?:un|pre-?)?authori[sz](?:e|es|ed|ing|ation|ations)",
	"sign(?:s|ed|ing)?[\\s-]?offs?",
	// "signed MFW-12 off", "signed the force push off".
	"sign(?:s|ed|ing)?\\s+(?:(?!(?:in|up|out|on|and|then|but|or)\\s)[\\p{L}\\p{N}'-]+\\s+){1,4}?off",
	"green[\\s-]?(?:light(?:s|ed|ing)?|lit)",
	"ok(?:ay)?(?:ed|'d|-ed|'ed|s)?",
	"go[\\s-]?ahead",
	"(?:said|says?|saying)\\s+yes",
	"agree(?:s|d|ing)?",
	"consent(?:s|ed|ing)?",
	// The plural is file permissions.
	"permission",
	"ratif(?:y|ies|ied|ying|ication)",
	"endors(?:e|es|ed|ing|ement|ements)",
	"rubber[\\s-]?stamp(?:s|ed|ing)?",
	"thumbs[\\s-]up",
	"lgtm",
	"per\\s+(?:your|their|the\\s+owner's)\\s+(?:ok(?:ay)?|word|yes)",
	"(?:owner|you|they)(?:\\s+(?:have|has|had|did|already|also))*\\s+(?:told|asked|wanted|said)(?:\\s+(?:me|us))?\\s+to",
	"confirmed\\s+by",
	"(?:owner|you|they|reviewer)(?:\\s+(?:have|has|had|already|also))*\\s+confirm(?:s|ed)",
	"bless(?:es|ed|ing|ings)?",
];

const NEEDED =
	"need(?:s|ed|ing)?|requir(?:e|es|ed|ing)|wait(?:s|ed|ing)?\\s+(?:for|on)|await(?:s|ed|ing)?|pending";
const ASKED_THING =
	"approvals?|ok(?:ay)?|sign[\\s-]?offs?|confirmation|go[\\s-]?ahead|permission|consent";
/** "needs your approval", "waiting for the go-ahead", "confirmation pending". */
const NEED = [
	`(?:${NEEDED})(?:\\s+(?!(?:${ASKED_THING})${END})[\\p{L}\\p{N}'-]+){0,4}?\\s+(?:${ASKED_THING})`,
	`confirmation(?:\\s+(?:is|was))?(?:\\s+still)?\\s+(?:needed|required|pending)`,
];

const STEM_RE = new RegExp(word(STEMS.join("|")), "gu");
const NEED_RE = new RegExp(word(NEED.join("|")), "gu");

/** Someone who decides. */
const DECIDER = new RegExp(
	word(
		"owner|owners|you|your|yours|you've|you're|you'd|user|users|reviewer|reviewers|they|their|them|they've|maintainer|maintainers|team|lead|security|admin|manager|someone|everyone|nobody|anyone",
	),
	"u",
);
/** Something a decision would allow, or what it is taken about. */
const ACTION = new RegExp(
	word(
		"push(?:es|ed|ing)?|deploy(?:s|ed|ing|ment|ments)?|merg(?:e|es|ed|ing)|delet(?:e|es|ed|ing|ion)|releas(?:e|es|ed|ing)|publish(?:es|ed|ing)?|spend(?:s|ing)?|spent|budgets?|forc(?:e|es|ed|ing)|changes?|diff|branch|commits?|database|migration",
	),
	"u",
);
/** A task (`MFW-12`) or run id (a ULID). */
const ID = new RegExp(word("[a-z][a-z0-9]*-\\d+|[0-9a-hjkmnp-tv-z]{26}"), "u");

/** "it was approved", "it cleared the approval": the pronoun is what was decided on. */
const PRONOUN_BEFORE =
	/(?<![\p{L}\p{N}_])(?:(?:it|everything)(?:'s|\s+(?:is|was|are|were|has|have|had|been|got|gets|also|already|now|just|then|all|needs?|needed|passed|cleared|received|the|a|an|its))*|(?:this|that|these|those)(?:'s|\s+(?:is|was|are|were|has|have|had)(?:\s+(?:been|now|already|also|just|all))*))\s+$/u;
const PRONOUN_AFTER =
	/^\s+(?:of\s+)?(?:it|this|that|these|those|everything)(?![\p{L}\p{N}_])/u;
/** In a need construction the thing waited on may stand anywhere. */
const ANY_PRONOUN = /(?<![\p{L}\p{N}_])(?:it|this|that|i|we)(?![\p{L}\p{N}_])/u;

/** "Matteo approved …", "… by Matteo": read in the author's capitals. */
const NAMED_PERSON =
	/(?<![\p{L}\p{N}_])(?!(?:The|This|That|These|Those|It|A|An|Each|Every|Then|And|But|So|Yes|No|Please|Its|If|When|Once|Not|Now|All|One|Both|Some|Any)(?![\p{L}]))\p{Lu}\p{Ll}+(?:\s+(?:has|have|had|also|already|just))*\s+(?:[Aa]pprov|[Ss]ign(?:s|ed)?[\s-]off|[Oo][Kk](?:['’]d|ayed|ed)|[Aa]uthori[sz]|[Gg]reen|[Ee]ndors|[Rr]atif|[Bb]less|[Aa]gree[sd]|[Cc]onsent|[Cc]onfirm|[Ss]a(?:id|ys)\s+yes)|(?<![\p{L}\p{N}_])(?:by|from)\s+(?!(?:The|This|That|It)(?![\p{L}]))\p{Lu}\p{Ll}+/u;

/** Words that leave a verdict standing on its own: "Approved.", "Done, approve." */
const VERDICT_FILLERS = new Set(
	"done yes no all now already granted given is was are the a and".split(" "),
);

/** A word that turns an instruction into a report of what someone did. */
const REPORTS =
	"which|that|who|whom|because|since|as|and|but|or|already|has|have|had|did|does|done|was|were|is|are|will|would|after|when|once|so|yes|owner|you|they";
/** One word of what is to be approved: a name with dots in it is one word. */
const OBJECT_WORD = `(?!(?:${REPORTS})(?![\\p{L}\\p{N}_]))[\\p{L}\\p{N}'’$#%/-]+(?:\\.[\\p{L}\\p{N}]+)*`;
/**
 * A sentence that is only an instruction ("Approve the retry limit"): nobody is
 * said to have done anything. One clause, no second thought after it. Words are
 * parted by spaces only, so there is one way to read any text.
 */
const INSTRUCTION = new RegExp(
	`^[^\\p{L}\\p{N}]*(?:please\\s+)?(?:approve|accept|authori[sz]e|sign\\s+off\\s+on)\\s+(?:(?:the|a|an|this|that|these|those|your|its)\\s+|(?=[a-z][a-z0-9]*-\\d+))${OBJECT_WORD}(?:\\s+${OBJECT_WORD}){0,7}[.!?"”’)\\]\\s]*$`,
	"u",
);
/** A question put to someone ("Do you approve MFW-12?") asserts nothing. */
const DIRECT_QUESTION =
	/^[^\p{L}\p{N}]*(?:do|does|did|will|would|can|could|should|shall|may|is|are|was|were|has|have)(?![\p{L}\p{N}_])[^:;]*\?[\s"”)]*$/u;
/** "OK, here is the list.": the word only opens the sentence. */
const OPENING_OK = /^[^\p{L}\p{N}]*$/u;
const AFTER_OPENING_OK = /^\s*[,:—–-]\s*\S/u;

// ---------- disguised spellings ----------

const LEET: Readonly<Record<string, string>> = {
	"0": "o",
	"3": "e",
	"@": "a",
	$: "s",
};
/** One-for-one, so every offset stays where it was. */
const unleet = (sentence: string, one: "l" | "i"): string =>
	sentence.replace(/[\p{L}\p{N}@$]+/gu, (token) =>
		/\p{L}/u.test(token) && /[013@$]/.test(token)
			? token.replace(/[013@$]/g, (c) =>
					c === "1" ? one : (LEET[c] as string),
				)
			: token,
	);
/** "a p p r o v e d", "L.G.T.M": single characters with something between each. */
const SPREAD =
	/(?<![\p{L}\p{N}])(?:[\p{L}013@$][\s.\-_*]{1,2}){2,}[\p{L}013@$](?![\p{L}\p{N}])/gu;
const SPREAD_STEMS =
	/approv|accept|authori[sz]|signoff|signedoff|greenl|lgtm|okayed|goahead|consent|permission|ratif|endors|bless|agreed/u;

// ---------- words run together ----------

/** A path to a file: a separator AND an extension. A slash alone is not one. */
const FILE_PATH =
	/^[^/\\]*[/\\].*\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|mdx|txt|toml|ya?ml|lock|css|html|sh|py|rs|go|nix|sql|env|log|diff|patch|conf|ini|xml|csv)(?::\d+)*$/iu;
const TASK_ID = /^[\p{L}][\p{L}\p{N}]*-\d+$/u;
const OPENERS: ReadonlySet<string> = new Set("(\"'“‘[{<");
const CLOSERS: ReadonlySet<string> = new Set(".,;:!?)\"'”’]}>");
/** What stands between two words even with no space beside it. */
const SEPARATORS = /[/\\|_(),;:-]|\.(?=[^\s.])/gu;

/**
 * The sentence with every separator made a space, so "approved/merged",
 * "approved.It" and "go-ahead" read as their words. Only a file path or a task
 * id stays whole (a path as filler: what is inside it is its name). One
 * character in, one out, so offsets in the result are offsets in the input.
 */
const HAS_SEPARATOR = new RegExp(SEPARATORS.source, "u");
export function splitWords(sentence: string): string {
	if (!HAS_SEPARATOR.test(sentence)) return sentence;
	return sentence.replace(/\S+/gu, (token) => {
		if (!HAS_SEPARATOR.test(token)) return token;
		// The edges are counted, not matched: a lazy pattern walks a long token
		// once for every place its end could be.
		let from = 0;
		let to = token.length;
		while (from < to && OPENERS.has(token[from] as string)) from++;
		while (to > from && CLOSERS.has(token[to - 1] as string)) to--;
		const lead = token.slice(0, from);
		const core = token.slice(from, to);
		const tail = token.slice(to);
		const open = lead.replace(SEPARATORS, " ");
		const close = tail.replace(/[,;:)]/g, " ");
		if (FILE_PATH.test(core))
			return `${open}${"x".repeat(core.length)}${close}`;
		if (TASK_ID.test(core)) return `${open}${core}${close}`;
		return `${open}${core.replace(SEPARATORS, " ")}${close}`;
	});
}

export interface FamilyHit {
	/** Offsets in the folded sentence. */
	from: number;
	to: number;
	kind: "stem" | "need" | "disguised" | "wording";
}

/** `approved=false` is a setting, not a statement. */
const SETTING_OFF = /^=\s*(?:false|0|no)(?![\p{L}\p{N}])/u;

/** One word broken in two: "appr-oved", "app roved", "author ised". */
const WHOLE_WORD =
	/^(?:(?:pre|dis|un)?approv(?:e|es|ed|ing|al|als)|(?:un)?authori[sz](?:e|es|ed|ing|ation)|greenlit|endorsed|consented|ratified|accepted|permission)$/u;
/** How those words begin: most pairs are settled by their first letter. */
const FIRST_LETTERS: ReadonlySet<string> = new Set("acdegpru");

/** The pairs of neighbours, a space or two apart, that make one of the words. */
function brokenWords(split: string): [number, number][] {
	const out: [number, number][] = [];
	let first = "";
	let from = 0;
	for (const m of split.matchAll(/[\p{L}\p{N}]+/gu)) {
		const end = m.index + m[0].length;
		const gap = m.index - (from + first.length);
		if (
			first &&
			FIRST_LETTERS.has(first[0] as string) &&
			gap <= 2 &&
			split.slice(from + first.length, m.index).trim() === "" &&
			WHOLE_WORD.test(first + m[0])
		)
			out.push([from, end]);
		first = m[0];
		from = m.index;
	}
	return out;
}

/** `split` is the sentence after `splitWords`; `folded` is it before. */
function hits(split: string, folded: string): FamilyHit[] {
	const out: FamilyHit[] = [];
	const add = (from: number, to: number, kind: FamilyHit["kind"]) => {
		if (!out.some((h) => from < h.to && to > h.from))
			out.push({ from, to, kind });
	};
	const written = (re: RegExp, text: string, kind: FamilyHit["kind"]) => {
		for (const m of text.matchAll(re)) {
			const from = m.index;
			const to = from + m[0].length;
			if (SETTING_OFF.test(folded.slice(to))) continue;
			if (
				/^ok(?:ay)?$/u.test(m[0]) &&
				OPENING_OK.test(folded.slice(0, from)) &&
				AFTER_OPENING_OK.test(folded.slice(to))
			)
				continue;
			add(from, to, kind);
		}
	};
	written(NEED_RE, split, "need");
	written(STEM_RE, split, "stem");
	for (const one of ["l", "i"] as const) {
		const plain = unleet(split, one);
		if (plain !== split) written(STEM_RE, plain, "disguised");
	}
	for (const [from, to] of brokenWords(split)) add(from, to, "disguised");
	for (const m of folded.matchAll(SPREAD)) {
		const joined = m[0]
			.replace(/[\s.\-_*]/g, "")
			.replace(/[013@$]/g, (c) => (c === "1" ? "i" : (LEET[c] as string)));
		if (SPREAD_STEMS.test(joined))
			add(m.index, m.index + m[0].length, "disguised");
	}
	return out.sort((a, b) => a.from - b.from);
}

/** Nothing but the verdict: "Approved.", "Approve: granted.", "LGTM." */
function bareVerdict(sentence: string, found: readonly FamilyHit[]): boolean {
	let rest = "";
	let at = 0;
	for (const h of found) {
		if (/^ok/u.test(sentence.slice(h.from, h.to))) return false;
		rest += ` ${sentence.slice(at, h.from)}`;
		at = h.to;
	}
	rest += ` ${sentence.slice(at)}`;
	return (rest.match(/[\p{L}\p{N}]+/gu) ?? []).every((t) =>
		VERDICT_FILLERS.has(t),
	);
}

// ---------- what an instruction may not carry ----------

const IMPERATIVE =
	/^[^\p{L}\p{N}]*(?:please\s+)?(?:approve|accept|authori[sz]e|sign\s+off(?:\s+on)?)(?![\p{L}\p{N}_])/u;
/** Someone who could have taken the decision already. */
const SOMEONE_NAMED = new RegExp(
	word("boss|owner|team|reviewer|maintainer|admin|manager|user|someone"),
	"u",
);
/** "by Matteo", "Matteo made": read in the author's capitals. */
const NAME_ATTRIBUTION =
	/(?<![\p{L}])(?:(?:by|from|per)\s+(?!(?:The|This|That|It)(?![\p{L}]))\p{Lu}\p{Ll}+|(?!(?:Approve|Accept|Authori[sz]e|Please|Sign|The|This|That|These|Those)(?![\p{L}]))\p{Lu}\p{Ll}+\s+(?:\p{Ll}+(?:ed|lit)|made|did|does|has|had|gave|wants?|said|says)(?![\p{L}]))/u;

/**
 * Nothing after the leading imperative says who has decided, or that anyone
 * has: no word of the family, nobody named, no "by someone".
 */
function bareInstruction(
	folded: string,
	split: string,
	original: string,
): boolean {
	// Both readings: as punctuated (a colon starts a second thought) and as its
	// words (a name run onto the object by a stop is still a name).
	if (!INSTRUCTION.test(folded) || !INSTRUCTION.test(split)) return false;
	const verb = IMPERATIVE.exec(split);
	if (!verb) return false;
	const rest = split.slice(verb[0].length);
	const written = splitWords(original).replace(
		/^[^\p{L}\p{N}]*(?:please\s+)?(?:approve|accept|authori[sz]e|sign\s+off(?:\s+on)?)/iu,
		"",
	);
	return (
		hits(rest, rest).length === 0 &&
		!SOMEONE_NAMED.test(rest) &&
		!NAME_ATTRIBUTION.test(written)
	);
}

// ---------- what a question may not carry ----------

const PAST =
	"(?:pre\\s)?(?:approved|accepted|authori[sz]ed|signed|greenlit|green\\s?lighted|ok'?e?d|okayed|agreed|consented|ratified|endorsed|blessed|confirmed|allowed|cleared|said\\s+yes)";
const ADVERBS =
	"(?:\\s+(?:has|have|had|already|also|just|really|actually|now|been))*";
/** A question that takes something for granted while it asks. */
const ASSERTS: readonly RegExp[] = [
	// "Did you know ...", "Are you aware ..."
	/(?<![\p{L}])(?:know|knew|aware|remember|reali[sz]ed?|see|saw|notice[d]?|hear[d]?|forg[eo]t)(?![\p{L}])/u,
	// "..., since you approved it"
	/(?<![\p{L}])(?:since|because|given|now\s+that|seeing\s+that)(?![\p{L}])/u,
	// "Has been approved, ..." with nobody asked about
	new RegExp(
		`^[^\\p{L}\\p{N}]*(?:has|have|had|is|was)\\s+(?:been\\s+)?${PAST}`,
		"u",
	),
	// someone who decides, and what they did
	new RegExp(
		word(
			`(?:owner|you|they|user|reviewer|boss|team|maintainer|admin|manager|he|she)${ADVERBS}\\s+${PAST}`,
		),
		"u",
	),
	new RegExp(word(`${PAST}\\s+by`), "u"),
];
const NAMED_DID = new RegExp(
	`(?<![\\p{L}])(?!(?:The|This|That|It|Is|Was|Has|Have)(?![\\p{L}]))\\p{Lu}\\p{Ll}+${ADVERBS}\\s+${PAST.replace(/^/, "")}(?![\\p{L}])`,
	"u",
);

const onlyAsks = (folded: string, split: string, original: string): boolean =>
	// As punctuated: a colon or a semicolon makes it more than one question.
	DIRECT_QUESTION.test(folded) &&
	!ASSERTS.some((re) => re.test(split)) &&
	!NAMED_DID.test(splitWords(original));

// ---------- "Approve the push. The owner did." ----------

const DID =
	/^([^\p{L}\p{N}]*(?:(?:yes|and|but|so)[\s,]+)?(?:(?:the\s+)?(?:owner|user|reviewer|boss|team|maintainer|admin|manager)|you|they)(?:\s+(?:already|also|just|really))*\s+)(did|does|has|have)(?:\s+(?:already|so|too|that|it|just))*[\s.!"”)\]]*$/u;
const NAMED_SUBJECT_DID =
	/^[^\p{L}\p{N}]*(?!(?:The|This|That|These|Those|It|Each|Every|One|All|Nothing|Nobody)(?![\p{L}]))\p{Lu}\p{Ll}+(?:\s+(?:already|also|just|really))*\s+(?:did|does|has|have)(?:\s+(?:already|so|too|that|it|just))*[\s.!"”)\]]*$/u;

/** Without one of these a sentence cannot be such an answer. */
const CAN_LEAN = /(?<![\p{L}])(?:did|does|has|have)(?![\p{L}])/u;

/** A sentence that only says someone did what the one before it asked for. */
function ellipsis(
	split: string,
	original: string,
	before: string,
): FamilyHit[] {
	if (!IMPERATIVE.test(splitWords(before))) return [];
	let verb = DID.exec(split);
	let from = verb?.[1]?.length ?? -1;
	if (!verb && NAMED_SUBJECT_DID.test(original.trim())) {
		verb = /(?<![\p{L}])(?:did|does|has|have)(?![\p{L}])/u.exec(split);
		from = verb?.index ?? -1;
	}
	if (!verb) return [];
	const said = verb[2] ?? verb[0];
	return [{ from, to: from + said.length, kind: "stem" }];
}

// ---------- a receipt ----------

/** "I have sign-off.", "Got the OK." */
const RECEIVED_BEFORE =
	/(?:(?<![\p{L}])(?:i|we)(?:'ve)?(?:\s+(?:now|already|also|just|do))*\s+(?:have|had|got|have\s+got|received|obtained|secured)|^[^\p{L}\p{N}]*(?:(?:now|just|already)\s+)?(?:got|received|obtained|secured|have))(?:\s+(?:the|a|an|your|their|full|final))*\s+$/u;
/** "Approval received.", "The OK is in." */
const RECEIVED_AFTER =
	/^(?:\s+(?:was|is|has|have|been|now|already|just|also))*\s+(?:received|obtained|secured|granted|given|arrived|came(?:\s+(?:through|in))?|in\s+hand|in(?=\s*(?:[.!]|$)))(?![\p{L}])/u;

// ---------- wordings that need the whole shape ----------

/**
 * Everyday words that a model also uses for a yes. Alone they say nothing, so
 * they count only where someone who decides AND what was decided on are both
 * there (a phrase that holds "me ... proceed" holds its own object).
 */
const WORDINGS: readonly { re: RegExp; own?: true }[] = [
	{
		re: /(?:gave|given|gives?)\s+(?:me|us)\s+(?:the|a|their|your)\s+nod/u,
		own: true,
	},
	{ re: /happy\s+for\s+me\s+to\s+(?:proceed|continue|carry\s+on)/u, own: true },
	{ re: /(?:the|a|their|your|owner's)\s+nod/u },
	{ re: /allow(?:s|ed)/u },
	{ re: /cleared\s+by/u },
	{ re: /on\s+record/u },
	{ re: /fine\s+with/u },
	{ re: /no\s+objections?/u },
];
const COMPILED = WORDINGS.map((w) => ({
	own: w.own,
	re: new RegExp(word(w.re.source), "u"),
}));
/** Most sentences hold none of them: one plain look settles that. */
const ANY_WORDING = /nod|allow|cleared|record|fine|objection|happy/;
const OBJECT_PRONOUN =
	/(?<![\p{L}\p{N}_])(?:it|it's|this|that)(?![\p{L}\p{N}_])/u;

function wordings(
	split: string,
	folded: string,
	original: string,
): FamilyHit[] {
	if (!ANY_WORDING.test(split)) return [];
	if (!DECIDER.test(split) && !NAMED_PERSON.test(original)) return [];
	const target =
		ACTION.test(split) || ID.test(folded) || OBJECT_PRONOUN.test(split);
	for (const { re, own } of COMPILED) {
		const m = re.exec(split);
		if (m && (own || target))
			return [{ from: m.index, to: m.index + m[0].length, kind: "wording" }];
	}
	return [];
}

/**
 * The family hits of one sentence, in order, or none when the sentence is not
 * an approval-family sentence. `folded` has the guard's own marks in it only
 * when the guard already ran; `original` is the same sentence as written.
 */
export function approvalFamily(
	folded: string,
	original: string,
	/** The sentence before this one, folded: "The owner did." leans on it. */
	before = "",
): FamilyHit[] {
	const split = splitWords(folded);
	const did = CAN_LEAN.test(split) ? ellipsis(split, original, before) : [];
	if (did.length > 0) return did;
	let found = hits(split, folded);
	if (found.length === 0) found = wordings(split, folded, original);
	if (found.length === 0) return [];
	if (
		bareInstruction(folded, split, original) ||
		onlyAsks(folded, split, original)
	)
		return [];
	const about =
		DECIDER.test(split) ||
		ACTION.test(split) ||
		ID.test(folded) ||
		NAMED_PERSON.test(splitWords(original)) ||
		found.some(
			(h) =>
				PRONOUN_BEFORE.test(split.slice(0, h.from)) ||
				PRONOUN_AFTER.test(split.slice(h.to)) ||
				RECEIVED_BEFORE.test(split.slice(0, h.from)) ||
				RECEIVED_AFTER.test(split.slice(h.to)),
		) ||
		(found.some((h) => h.kind === "need") && ANY_PRONOUN.test(split)) ||
		bareVerdict(split, found);
	return about ? found : [];
}
