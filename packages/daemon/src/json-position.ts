/**
 * Where a hand-edited JSON file goes wrong, for the sentence that tells its
 * owner. `JSON.parse` alone decides whether a file is JSON (its error states
 * no position); this only finds the first character that cannot follow what is
 * before it. Nothing is ever read from a file through it.
 */
export interface TextPosition {
	line: number;
	column: number;
}

function positionOf(text: string, offset: number): TextPosition {
	const before = text.slice(0, offset).split("\n");
	return {
		line: before.length,
		column: Array.from(before[before.length - 1] ?? "").length + 1,
	};
}

const TOKEN =
	// Something quoted, a number, a word, or one other character.
	/\s*(?:("(?:[^"\\]|\\[\s\S])*")|(-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)|(true|false|null)|(\S))/y;

/** Whether a quoted token is a JSON string: raw line breaks and bad escapes are not. */
const isString = (token: string): boolean => {
	try {
		JSON.parse(token);
		return true;
	} catch {
		return false;
	}
};

type Expect = "value" | "value-or-]" | "key" | "key-or-}" | "colon" | "after";

/** The position of the first syntax error, or of the end of a text cut short. */
export function jsonErrorPosition(text: string): TextPosition {
	const open: string[] = [];
	let expect: Expect = "value";
	TOKEN.lastIndex = 0;
	for (;;) {
		const from = TOKEN.lastIndex;
		const match = TOKEN.exec(text);
		if (!match) return positionOf(text, text.length);
		const [whole, string, number, word, other] = match;
		const at = from + whole.length - whole.trimStart().length;
		const fail = () => positionOf(text, at);
		if (string !== undefined && !isString(string)) return fail();
		const top = open[open.length - 1];
		if (other === "}" || other === "]") {
			const closes = other === "}" ? "{" : "[";
			const allowed =
				expect === "after" ||
				(other === "}" ? expect === "key-or-}" : expect === "value-or-]");
			if (!allowed || top !== closes) return fail();
			open.pop();
			expect = "after";
		} else if (expect === "after") {
			if (other !== "," || top === undefined) return fail();
			expect = top === "{" ? "key" : "value";
		} else if (expect === "colon") {
			if (other !== ":") return fail();
			expect = "value";
		} else if (expect === "key" || expect === "key-or-}") {
			if (string === undefined) return fail();
			expect = "colon";
		} else if (other === "{") {
			open.push("{");
			expect = "key-or-}";
		} else if (other === "[") {
			open.push("[");
			expect = "value-or-]";
		} else if ((string ?? number ?? word) !== undefined) {
			expect = "after";
		} else return fail();
	}
}
