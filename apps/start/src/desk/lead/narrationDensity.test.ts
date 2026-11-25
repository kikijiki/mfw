import { describe, expect, test } from "bun:test";
import { HostEvidence } from "@mfw/daemon/claims";
import {
	buildNarration,
	type NarrationFacts,
} from "@mfw/daemon/lead/narration";
import { focusStops, narrationPieces, type Piece } from "./narrationPieces";

const none = { count: 0, first: null, overnight: false, anchored: false };
const quiet: NarrationFacts = {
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
	landed: none,
	failedSince: 0,
	needsYou: 0,
	note: null,
	folded: 0,
};
const note = {
	title: "Approve the retry limit",
	ref: "task:T-9",
	critical: false,
	duplicatesOverride: false,
};
const landed = (title: string, over = {}) => ({
	count: 1,
	first: { title, taskId: "T-1" },
	overnight: false,
	anchored: false,
	...over,
});

const flat = (parts: Piece[]): string =>
	parts.map((p) => (p.kind === "claim" ? flat(p.parts) : p.text)).join("");

/** What is marked, by class, in reading order. */
function marked(over: Partial<NarrationFacts>) {
	const { narration } = buildNarration(
		{ ...quiet, ...over },
		HostEvidence.empty(),
	);
	const pieces = narrationPieces(narration.spans);
	const out = {
		seen: [] as string[],
		told: [] as string[],
		read: [] as string[],
	};
	for (const p of pieces) {
		if (p.kind !== "claim") continue;
		const key =
			p.claim === "host-observed"
				? "seen"
				: p.claim === "agent-reported"
					? "told"
					: "read";
		out[key].push(flat(p.parts));
	}
	return { pieces, ...out };
}

/** The ten scenarios of the P1.2c review, and the phrases the prototype would mark in each. */
const SCENARIOS: {
	name: string;
	over: Partial<NarrationFacts>;
	seen: string[];
	read: string[];
	stops: number;
}[] = [
	{
		name: "calm, one landed, two at work, one small ask",
		over: {
			landed: landed("The delivery worker", { overnight: true }),
			working: 2,
			areas: [{ name: null, count: 2 }],
			needsYou: 1,
			note,
		},
		seen: ["Landed overnight: “The delivery worker”", "Two agents are at work"],
		// Four sentences do not fit: the tone sentence is the one that goes.
		read: ["I need one small thing from you, whenever you have a minute"],
		stops: 3,
	},
	{
		name: "calm, tone sentence kept",
		over: { working: 2, areas: [{ name: null, count: 2 }], needsYou: 1, note },
		seen: ["Two agents are at work"],
		read: [
			"It's a calm one",
			"I need one small thing from you, whenever you have a minute",
		],
		stops: 2,
	},
	{
		name: "busy with a note",
		over: {
			working: 6,
			areas: [{ name: "Billing", count: 6 }],
			needsYou: 2,
			note,
			folded: 1,
		},
		seen: ["Six agents are at work in “Billing”"],
		read: [
			"A busy one",
			"I need one small thing from you, whenever you have a minute, and one more can wait",
		],
		stops: 2,
	},
	{
		name: "ten agents in two areas",
		over: {
			working: 10,
			areas: [
				{ name: "Billing", count: 8 },
				{ name: "Search", count: 2 },
			],
			waiting: 2,
		},
		seen: ["Ten agents are working", "Two are waiting"],
		read: ["A busy one"],
		stops: 2,
	},
	{
		name: "six areas",
		over: {
			working: 12,
			areas: ["A", "B", "C", "D", "E", "F"].map((name) => ({
				name,
				count: 2,
			})),
		},
		seen: ["Twelve agents are working"],
		read: ["A busy one"],
		stops: 1,
	},
	{
		name: "offline: the last narration, frozen, reads as it did",
		over: { working: 1, sole: { title: "Retry queue", taskId: "T-4" } },
		seen: ["One agent is at work on “Retry queue”"],
		read: ["It's a calm one"],
		stops: 1,
	},
	{
		name: "a critical note leads: only the short asserting part is marked, the title is a name",
		over: {
			needsYou: 1,
			note: { ...note, title: "Fix flaky session-store test", critical: true },
			folded: 3,
		},
		seen: ["One thing needs you now", "Nobody is working right now"],
		read: ["and three more can wait"],
		stops: 2,
	},
	{
		name: "paused",
		over: { paused: true, working: 3, areas: [{ name: null, count: 3 }] },
		seen: ["I'm on hold", "Three agents are at work"],
		read: ["The agents keep working"],
		stops: 2,
	},
	{
		name: "auth hold",
		over: {
			authHold: "claude-cli",
			working: 2,
			areas: [{ name: null, count: 2 }],
		},
		seen: ["Claude needs you to sign in again", "Two agents are at work"],
		read: [],
		stops: 2,
	},
	{
		name: "failed run",
		over: { failedSince: 1, working: 1 },
		seen: ["One run failed", "One agent is at work"],
		read: [],
		stops: 2,
	},
	{
		name: "empty desk",
		over: { empty: true },
		seen: ["Nothing here yet"],
		read: ["The lead is ready when the first task exists"],
		stops: 1,
	},
	{
		name: "night: the greeting is the browser's, the line is the same",
		over: { landed: landed("Webhooks", { overnight: true }), working: 1 },
		seen: ["Landed overnight: “Webhooks”", "One agent is at work"],
		read: ["It's a calm one"],
		stops: 2,
	},
];

describe("marking density: sparse like the prototype, never a wall of underlines", () => {
	for (const c of SCENARIOS)
		test(c.name, () => {
			const m = marked(c.over);
			expect(m.seen).toEqual(c.seen);
			expect(m.read).toEqual(c.read);
			expect(focusStops(m.pieces)).toBe(c.stops);
		});

	test("no scenario has more than one solid phrase per sentence, nor a mark on connecting words", () => {
		const connectors =
			/^(?:and|so|but|since|across|in the last day|for the others to land|whenever)\b/i;
		for (const c of SCENARIOS) {
			const m = marked(c.over);
			for (const phrase of m.seen) {
				expect(connectors.test(phrase)).toBe(false);
				// A solid phrase is short: the asserting verb phrase and its label, not a clause chain.
				expect(phrase.length).toBeLessThan(60);
			}
			// Sentences: solid phrases never share one.
			let solid = 0;
			for (const p of m.pieces) {
				if (p.kind === "text" && /[.!?]["”’')]*(\s|$)/.test(p.text)) solid = 0;
				if (p.kind === "claim" && p.claim === "host-observed") {
					solid++;
					expect(solid).toBe(1);
				}
			}
		}
	});

	test("the words are never changed by the regrouping", () => {
		for (const c of SCENARIOS) {
			const { narration } = buildNarration(
				{ ...quiet, ...c.over },
				HostEvidence.empty(),
			);
			expect(flat(narrationPieces(narration.spans))).toBe(
				narration.spans.map((s) => s.text).join(""),
			);
		}
	});
});
