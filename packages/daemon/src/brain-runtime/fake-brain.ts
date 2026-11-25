import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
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
 * The variable alone (set by mistake, or by a hostile environment) does
 * nothing, and `fakeBrainRefusal` says so loudly at boot instead of failing
 * quietly open. Documented in docs/threat-model.md.
 *
 * It is a model, so everything it says still goes through the same gates as a
 * real one: the answer validator, the read-only registry, the claim guard, and
 * the rule that an offer is the owner's own words and a click away.
 */
export const FAKE_BRAIN_MARKER = ".fake-brain-ok";

export function fakeBrainEnabled(
	env: Record<string, string | undefined>,
	mfwHome: string,
): boolean {
	return (
		env.MFW_FAKE_BRAIN === "1" && existsSync(join(mfwHome, FAKE_BRAIN_MARKER))
	);
}

/** Set without the marker: someone asked for the fake in a home that does not allow it. */
export function fakeBrainRefusal(
	env: Record<string, string | undefined>,
	mfwHome: string,
): string | null {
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

function owner(prompt: string): string {
	const m =
		/<data-[0-9a-f]+ label="the owner's question"[^>]*>\n([\s\S]*?)\n<\/data-[0-9a-f]+>/.exec(
			prompt,
		);
	return (m?.[1] ?? "").toLowerCase();
}

/** The cards the board read returned, newest data block first. */
function boardTasks(prompt: string): { id: string; title: string }[] {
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
			(t: { id?: unknown; title?: unknown }) =>
				typeof t.id === "string" && typeof t.title === "string"
					? [{ id: t.id, title: t.title }]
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
		const q = owner(prompt);
		const usage = { inputTokens: 200, outputTokens: 40 };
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
