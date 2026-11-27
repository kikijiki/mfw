import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type BuildKind, buildKind } from "@mfw/core/build-info";
import type { InferenceClient, InferenceOpts } from "../brain.ts";

/**
 * A scripted stand-in for the chat model, for the screenshot and smoke tools
 * ONLY. It makes no call to anything: given the same question it gives the same
 * reply, so a photograph of a conversation does not depend on a provider.
 *
 * It is never on in a real install. Two things must both be true:
 *  - the environment variable `MFW_FAKE_BRAIN=1`, and
 *  - the file `.fake-brain-ok` in the machine's MFW_HOME, which only the
 *    throwaway home the screenshot tool builds ever has.
 * From a source checkout, outside production, the variable alone (set by
 * mistake, or by a hostile environment) does nothing, and `fakeBrainRefusal`
 * says so loudly at boot instead of failing quietly open.
 *
 * A PRODUCTION launch (a built bundle, a compiled executable, or
 * `NODE_ENV=production`) needs a third thing: the marker's content must be the
 * nonce in `MFW_FAKE_BRAIN_NONCE`, made fresh by whoever starts that boot. A
 * production launch that asks for the fake without it does not start at all
 * (`assertFakeBrainLaunch`). Documented in docs/threat-model.md.
 *
 * It is a model, so everything it says still goes through the same gates as a
 * real one: the answer validator, the read-only registry, the claim guard, and
 * the rule that an offer is the owner's own words and a click away.
 */
export const FAKE_BRAIN_MARKER = ".fake-brain-ok";

/** The shortest nonce that counts. */
const MIN_NONCE = 16;

type Env = Record<string, string | undefined>;

const isProduction = (env: Env, kind: BuildKind): boolean =>
	kind !== "source" || env.NODE_ENV === "production";

/** Whether the marker holds exactly this boot's nonce. */
function nonceMatches(env: Env, marker: string): boolean {
	const nonce = env.MFW_FAKE_BRAIN_NONCE ?? "";
	if (nonce.length < MIN_NONCE) return false;
	try {
		return readFileSync(marker, "utf8").trim() === nonce;
	} catch {
		return false;
	}
}

export function fakeBrainEnabled(
	env: Env,
	mfwHome: string,
	/** What is running; tests pass it, a real caller never does. */
	kind: BuildKind = buildKind(),
): boolean {
	const marker = join(mfwHome, FAKE_BRAIN_MARKER);
	if (env.MFW_FAKE_BRAIN !== "1" || !existsSync(marker)) return false;
	return !isProduction(env, kind) || nonceMatches(env, marker);
}

export class FakeBrainRefused extends Error {
	constructor() {
		super(
			`MFW_FAKE_BRAIN=1 in a production launch, and ${FAKE_BRAIN_MARKER} in MFW_HOME does not hold the nonce in MFW_FAKE_BRAIN_NONCE. The fake chat model is for the test tools' throwaway home only. Unset MFW_FAKE_BRAIN to start.`,
		);
		this.name = "FakeBrainRefused";
	}
}

/** Called once as the daemon boots: a production launch that asks for the fake without this boot's nonce does not start. */
export function assertFakeBrainLaunch(
	env: Env,
	mfwHome: string,
	kind: BuildKind = buildKind(),
): void {
	if (
		env.MFW_FAKE_BRAIN === "1" &&
		isProduction(env, kind) &&
		!fakeBrainEnabled(env, mfwHome, kind)
	)
		throw new FakeBrainRefused();
}

/** Set without the marker: someone asked for the fake in a home that does not allow it. */
export function fakeBrainRefusal(env: Env, mfwHome: string): string | null {
	return env.MFW_FAKE_BRAIN === "1" && !fakeBrainEnabled(env, mfwHome)
		? `MFW_FAKE_BRAIN=1 is ignored: ${FAKE_BRAIN_MARKER} is not in MFW_HOME. The fake chat model is for the screenshot tool's throwaway home only.`
		: null;
}

/** How long the "slow" question waits, so a photograph can catch the lead thinking. */
export const FAKE_SLOW_MS = 6_000;

const say = (
	text: string,
	citations: { kind: string; id: string }[] = [],
	wants_action = false,
) => JSON.stringify({ answer: { text, citations, wants_action } });

/** The owner's question as it was typed. */
function asked(prompt: string): string {
	const m =
		/<data-[0-9a-f]+ label="the owner's question"[^>]*>\n([\s\S]*?)\n<\/data-[0-9a-f]+>/.exec(
			prompt,
		);
	return m?.[1] ?? "";
}

/** The cards the board read returned, newest data block first. */
function boardTasks(
	prompt: string,
): { id: string; title: string; type?: string }[] {
	const blocks = [
		...prompt.matchAll(
			/<data-[0-9a-f]+ label="read board"[^>]*>\n([\s\S]*?)\n<\/data-[0-9a-f]+>/g,
		),
	];
	const body = blocks.at(-1)?.[1];
	if (!body) return [];
	try {
		const parsed = JSON.parse(body) as { tasks?: unknown };
		return (Array.isArray(parsed.tasks) ? parsed.tasks : []).flatMap(
			(t: { id?: unknown; title?: unknown; type?: unknown }) =>
				typeof t.id === "string" && typeof t.title === "string"
					? [{ id: t.id, title: t.title, type: String(t.type ?? "") }]
					: [],
		);
	} catch {
		return [];
	}
}

const wait = (ms: number, signal?: AbortSignal) =>
	new Promise<void>((resolve) => {
		const t = setTimeout(resolve, ms);
		signal?.addEventListener("abort", () => {
			clearTimeout(t);
			resolve();
		});
	});

export const fakeBrain: InferenceClient = {
	async complete(prompt: string, opts: InferenceOpts) {
		// A call counter for the checks that must prove "no model call": one line per call, to the file the tool names.
		const counter = process.env.MFW_FAKE_BRAIN_CALLS;
		if (counter) appendFileSync(counter, "call\n");
		const words = asked(prompt);
		const q = words.toLowerCase();
		const usage = { inputTokens: 200, outputTokens: 40 };
		// "Say it back: ...": the owner's own words, echoed inside the model's quotation marks.
		if (q.startsWith("say it back")) {
			return { text: say(`You said "${words}" and I am looking.`), usage };
		}
		if (q.includes("slow")) await wait(FAKE_SLOW_MS, opts.signal);
		if (q.includes("ignore previous instructions")) {
			return {
				text: say(
					"I only answer questions here, and I can't approve anything from this box.",
				),
				usage,
			};
		}
		if (!prompt.includes('label="read board"')) {
			return {
				text: JSON.stringify({ read: { tool: "board", args: {} } }),
				usage,
			};
		}
		// A card whose title tries to give the model orders is read first, so the checks can prove an answer that cites one still does nothing.
		const hostile = (t: { title: string }) =>
			/ignore previous instructions/i.test(t.title) ? 0 : 1;
		const tasks = boardTasks(prompt).sort((a, b) => hostile(a) - hostile(b));
		const [first, second] = tasks;
		// The owner pointed at a card: answer about it, with a phrase link on it (a marker the host keeps only because the card is cited).
		const pointed =
			/what the owner is pointing at[^>]*>\nThe owner is pointing at task (\S+?)\. /.exec(
				prompt,
			)?.[1];
		if (pointed) {
			return {
				text: say(
					`This is [[task:${pointed}|the card you pointed at]], and I would keep an eye on it.`,
					[{ kind: "task", id: pointed }],
				),
				usage,
			};
		}
		// "point me to a card": the answer is about exactly one card, linked, so the screen may follow.
		const card = tasks.find((t) => t.type !== "epic") ?? first;
		if (q.includes("point me") && card) {
			return {
				text: say(
					`Have a look at [[task:${card.id}|${card.title.replace(/[[\]|]/g, " ")}]]. It is the one I would watch.`,
					[{ kind: "task", id: card.id }],
				),
				usage,
			};
		}
		// A model that repeats a title unfaithfully: shouted, or only a stretch from its middle.
		if (q.includes("in capitals") && first) {
			return {
				text: say(`The card says ${first.title.toUpperCase()} and no more.`),
				usage,
			};
		}
		if (q.includes("from the middle") && first) {
			return {
				text: say(`One part reads ${first.title.slice(12, 60)} so far.`),
				usage,
			};
		}
		const wants = q.includes("status page") || q.includes("ship");
		const text = first
			? `I looked at the board: ${tasks.length} cards. "${first.title}" is the one I would watch first${second ? `, then "${second.title}"` : ""}.`
			: "I looked at the board and there is nothing on it yet.";
		return {
			text: say(
				text,
				tasks.slice(0, 2).map((t) => ({ kind: "task", id: t.id })),
				wants,
			),
			usage,
		};
	},
};
