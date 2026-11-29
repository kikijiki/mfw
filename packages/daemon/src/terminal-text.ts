/** For a terminal: anything that cannot be seen, or moves the cursor, is spelled out. */
export const shown = (value: string): string =>
	JSON.stringify(value).replace(
		/[\p{C}\p{Zl}\p{Zp}ᅟᅠ⠀ㅤﾠ]/gu,
		(ch) => `\\u{${(ch.codePointAt(0) ?? 0).toString(16)}}`,
	);
