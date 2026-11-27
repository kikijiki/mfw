/**
 * The words of ordinary talk about a project's work. A chat answer uses them
 * all the time, so a card's title made only of them is not what makes an answer
 * the card's words (`chat-answer.ts`).
 *
 * What is NOT here matters as much: no word that gives or claims authority (I,
 * you, we, lead, says, yes, ok, go, stop, approve, cancel, merge, deploy,
 * allow, confirm, send, delete, pay) and no status word (done, fixed, passed,
 * verified, ready). `everyday-words-pinned.test.ts` holds the list of those.
 *
 * How a title is then looked for:
 *  - one with any other word is looked for in any capitals, spacing and
 *    punctuation, whole and in part, from six letters;
 *  - one under six letters (Done, Fixed, OK, Yes) is matched only whole, as
 *    whole words, in any capitals;
 *  - one of up to five of these words is matched only whole: in any capitals,
 *    spacing and punctuation from three words, and in its own capitals at one
 *    or two.
 */
const WORDS = `
a about after again all also an and any are as at back be because been before
being between both but by can could did do does during each either every few
first for from further had has have having here how if in into is it its itself
just last later least less like may might more most much must need needs new
next no nor not nothing now of off old on once one only or other our out over
own per rather same should since so some soon still such than that the their
them then there these they thing things this those three through to today
tomorrow too two under until up upon use very via was way well were what when
where whether which while who why will with within without word words would
yesterday yet

add added adding agent agents api app auth backup branch branches bug bugs build
builds button cache card cards change changed changes chart charts check checks
ci clean cleanup client code color colors column commit component components
config configuration copy daily dark dashboard data database db default
dependencies dependency design desktop dev doc docs document documentation
documents download draft editor email error errors export fail failed failing
failure feature features field file files filter filters fix flow font fonts
footer form handle handling header history icon icons image images
import importer improve improving index issue issues item items job jobs label
labels layout library light link links list lint load loading log logging login
logout logs main make menu message messages metrics migration mobile mode model
models module modules monitoring name note notes notification notifications open
package packages page pages pagination part performance plan plans profile
project projects queries query queue read readme refactor release releases
remaining report reports request requests result results retries retry review
reviews run runs schema screen script scripts search security server service
services session sessions set setting settings setup show sidebar signup slow
sort sorting speed start status step steps style styles support sync table
tables task tasks team test testing tests text theme time title titles token
tokens tool tools type types ui update updates upload uploads user users
validation version view views wait waiting web week work working write writing
`;

const EVERYDAY: ReadonlySet<string> = new Set(WORDS.trim().split(/\s+/));

/** Whether a word, in any case, is everyday talk. A number and a word of one or two letters are. */
export function isEveryday(word: string): boolean {
	const plain = word.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
	if (/^\p{N}*$/u.test(plain)) return true;
	if (EVERYDAY.has(plain)) return true;
	// "I" is authority, not filler; any other very short word says nothing by itself.
	return (
		plain.length <= 2 && !["i", "we", "me", "ok", "my", "go"].includes(plain)
	);
}
