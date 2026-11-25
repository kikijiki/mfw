import { contrast } from "./contrast";

/**
 * The colour tokens, as the catalog documents them: name, what it is in the
 * room, and its Daylight and Lamp values. `tokens.css` is the source;
 * `catalogTokens.test.ts` reads it and fails if this table drifts from it.
 */
export interface TokenRow {
	name: string;
	/** What it is for, in the room's words. */
	role: string;
	day: string;
	lamp: string;
}

export const TOKEN_ROWS: readonly TokenRow[] = [
	{
		name: "room",
		role: "the room behind everything",
		day: "#efe7d8",
		lamp: "#1e1a15",
	},
	{
		name: "room2",
		role: "hover, the active tab",
		day: "#e6dcc9",
		lamp: "#29241d",
	},
	{
		name: "paper",
		role: "notes, sheets, the input",
		day: "#fbf6ec",
		lamp: "#2d2720",
	},
	{ name: "ink", role: "text", day: "#2a251e", lamp: "#efe6d5" },
	{ name: "ink2", role: "secondary text", day: "#5f5547", lamp: "#c0b49f" },
	{ name: "ink3", role: "ids, placeholders", day: "#6f6454", lamp: "#a89c88" },
	{ name: "line", role: "hairlines", day: "#cfc3ad", lamp: "#40382d" },
	{
		name: "edge",
		role: "the border of a control",
		day: "#877a65",
		lamp: "#85785f",
	},
	{ name: "board", role: "the lead's screen", day: "#21352d", lamp: "#17241f" },
	{
		name: "board2",
		role: "lines on the screen",
		day: "#2a4238",
		lamp: "#20322a",
	},
	{
		name: "chalk",
		role: "text on the screen",
		day: "#f1ead9",
		lamp: "#efe8d8",
	},
	{
		name: "chalk2",
		role: "secondary text on the screen",
		day: "#b7c2b0",
		lamp: "#adb9a7",
	},
	{
		name: "chalk3",
		role: "ids on the screen",
		day: "#8da093",
		lamp: "#7d8f83",
	},
	{
		name: "sun",
		role: "alive: faces, live work",
		day: "#e7ad45",
		lamp: "#e0a544",
	},
	{
		name: "sun-ink",
		role: "the eyes on a sun face",
		day: "#2a251e",
		lamp: "#2a251e",
	},
	{
		name: "sun-text",
		role: "amber text on paper",
		day: "#855500",
		lamp: "#e0a544",
	},
	{
		name: "warm",
		role: "needs you, on paper",
		day: "#a84018",
		lamp: "#f09467",
	},
	{
		name: "warm-b",
		role: "needs you, on the screen",
		day: "#f09467",
		lamp: "#f09467",
	},
	{
		name: "warm-fg",
		role: "text on a warm fill",
		day: "#ffffff",
		lamp: "#1e1a15",
	},
	{ name: "moss", role: "seen, on paper", day: "#4f6f43", lamp: "#a5cc92" },
	{
		name: "moss-b",
		role: "seen, on the screen",
		day: "#a5cc92",
		lamp: "#a5cc92",
	},
];

/** The pairs a component can draw, with the ratio each must reach (4.5 text, 3 for marks and borders). */
export interface Pair {
	fg: string;
	bg: string;
	use: string;
	min: 3 | 4.5;
}

export const PAIRS: readonly Pair[] = [
	{ fg: "ink", bg: "room", use: "text on the room", min: 4.5 },
	{ fg: "ink2", bg: "room", use: "secondary text on the room", min: 4.5 },
	{ fg: "ink3", bg: "room", use: "ids and placeholders on the room", min: 4.5 },
	{ fg: "ink", bg: "paper", use: "text on a note", min: 4.5 },
	{ fg: "ink2", bg: "paper", use: "secondary text on a note", min: 4.5 },
	{ fg: "warm", bg: "room", use: "“needs you” on the room", min: 4.5 },
	{ fg: "warm", bg: "paper", use: "“needs you” on a note", min: 4.5 },
	{ fg: "sun-text", bg: "paper", use: "amber text on a note", min: 4.5 },
	{ fg: "moss", bg: "paper", use: "the seen underline on a note", min: 3 },
	{ fg: "edge", bg: "paper", use: "the border of a control", min: 3 },
	{ fg: "warm-fg", bg: "warm", use: "text on a warm fill", min: 4.5 },
	{ fg: "sun-ink", bg: "sun", use: "the eyes on a face", min: 4.5 },
	{ fg: "chalk", bg: "board", use: "text on the screen", min: 4.5 },
	{ fg: "chalk2", bg: "board", use: "secondary text on the screen", min: 4.5 },
	{ fg: "chalk3", bg: "board", use: "ids on the screen", min: 4.5 },
	{ fg: "warm-b", bg: "board", use: "“needs you” on the screen", min: 4.5 },
	{
		fg: "moss-b",
		bg: "board",
		use: "the seen underline on the screen",
		min: 3,
	},
];

const hexOf = (name: string, mode: "day" | "lamp"): string => {
	const row = TOKEN_ROWS.find((r) => r.name === name);
	if (!row) throw new Error(`unknown token ${name}`);
	return row[mode];
};

/** The ratio of a pair in one light. */
export const ratio = (pair: Pair, mode: "day" | "lamp"): number =>
	contrast(hexOf(pair.fg, mode), hexOf(pair.bg, mode));

/** The type scale: size in px, the token, and where it is used. */
export const TYPE_SCALE: readonly { px: number; token: string; use: string }[] =
	[
		{
			px: 32,
			token: "--fs-3xl",
			use: "The lead's newest sentence; screen titles",
		},
		{ px: 26, token: "--fs-2xl", use: "Phone screen titles, sheet titles" },
		{ px: 21, token: "--fs-xl", use: "Note titles, ledes, the wordmark" },
		{
			px: 18,
			token: "--fs-l",
			use: "Older conversation, the input, the lead's name",
		},
		{ px: 17, token: "--fs-b", use: "Reading text" },
		{ px: 15.5, token: "--fs-m", use: "Lines of state, chips, banners" },
		{ px: 14.5, token: "--fs-s", use: "Small print, tips" },
		{ px: 13, token: "--fs-xs", use: "Marks and the marker line" },
	];
