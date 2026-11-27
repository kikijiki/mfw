/**
 * Refs no part of mfw may take, shared by the grammar's tests and the API's.
 * Every special character is built from its code point, so no source file has
 * to hold an invisible or bidi character.
 */
const u = (...cp: number[]) => String.fromCodePoint(...cp);

export const BAD_ABOUT_REFS: readonly [string, string][] = [
	["a bidi override", `task:MFW${u(0x202e)}-3`],
	["a bidi isolate", `run:01J${u(0x2066)}Q${u(0x2069)}`],
	["tag characters", `task:MFW-3${u(0xe0041, 0xe0042)}`],
	["a zero-width space", `task:MFW${u(0x200b)}-3`],
	["a zero-width joiner", `group:G${u(0x200d)}1`],
	["a byte-order mark", `task:${u(0xfeff)}MFW-3`],
	["a Hangul filler", `task:MFW${u(0x3164)}3`],
	["a blank braille cell", `task:MFW${u(0x2800)}3`],
	["a choseong filler", `run:a${u(0x115f)}b`],
	["a control character", `task:a${u(0x07)}b`],
	["a soft hyphen", `task:MFW${u(0xad)}3`],
	["a fullwidth letter", `task:${u(0xff2d)}FW-3`],
	["a path out of the tree", "task:../../etc/passwd"],
	["a slash", "task:a/b"],
	["a colon", "task:a:b"],
	["two dots alone", "task:.."],
	["one dot alone", "run:."],
	["200 characters", `task:${"a".repeat(200)}`],
	["101 characters", `run:${"a".repeat(101)}`],
	["a quote mark", `task:MFW-3${u(0x201d)}`],
	["an angle bracket", "task:<img>"],
	["a percent escape", "task:%2e%2e"],
	["a decision that is not a number", "decision:1a"],
	["an unknown kind", "secret:MFW-3"],
];
