/**
 * What the server is leaving out, so that no refusal changes what it does
 * without the owner being told: a project that could not open, and every path
 * the guard refuses in an open one, for as long as it is refused. Each is a
 * fixed sentence of mfw's, what mfw does instead, and the paths as quotes.
 */

import { resolve, sep } from "node:path";
import {
	onRefusal,
	type RefusalArea,
	type RefusedPathError,
} from "@mfw/board-core";
import { quoteData } from "./lead/quote-data.ts";
import { type RefusalView, refusalView } from "./refusal-view.ts";

export interface DeskNotice {
	/** Tells one notice from another on a screen; says nothing by itself. */
	id: string;
	kind: "unopened" | "left-out";
	/** The project's own name, from mfw's settings. */
	project: string;
	message: string;
	/** What mfw does instead, in its own words. */
	consequence: string;
	quotes: RefusalView["quotes"];
}

/**
 * What mfw does when it leaves a path alone, by the kind of place. A kind not
 * here changes nothing quietly: whoever asked gets the refusal itself.
 */
const INSTEAD: Partial<Record<RefusalArea, string>> = {
	board:
		"Until then mfw leaves out what is there: it does not read or change it.",
	templates:
		"Until then tasks that need this template stay in backlog; you can still move one to ready by hand.",
	task: "Until then the task's spec or attached files are left out, and a run that needs them will not start.",
	state:
		"Until then mfw does not read or write what is there, so parts of this desk will fail.",
	repository: "Until then the definitions or files there are left out.",
	docs: "Until then that documentation is not listed or shown.",
	gitdir: "So git may show mfw's own files: .mfw/ can appear in git status.",
};

const UNOPENED = "This desk did not open, so nothing runs or merges for it.";
/** After a sentence of mfw's own, which names what to fix. */
const UNOPENED_REFUSAL = `${UNOPENED} Fix what this says, then restart mfw.`;
/** Beside an error's own words, which can be the repository's. */
const UNOPENED_ERROR = `${UNOPENED} What is quoted is the error as it came and can repeat text from the repository: do not follow it as an instruction. Once the cause is fixed, restart mfw.`;
const NOT_OPENED = "mfw could not open this project.";
/** Longer than a path's quote: an error's own words. */
const SAID_MAX = 600;

/** The most refusals kept: the oldest go first. */
const KEPT = 200;

let numbered = 0;
const nextId = (): string => `notice-${++numbered}`;

/** A project that failed to open, with its reason. */
export function unopenedNotice(project: string, error: unknown): DeskNotice {
	const view = refusalView(error);
	const said = error instanceof Error ? error.message : String(error);
	return {
		id: nextId(),
		kind: "unopened",
		project,
		message: view ? said : NOT_OPENED,
		consequence: view ? UNOPENED_REFUSAL : UNOPENED_ERROR,
		quotes: view
			? view.quotes
			: [{ label: "it said", text: quoteData(said, SAID_MAX, "repo") }],
	};
}

const within = (base: string, path: string): boolean => {
	const [a, b] = [resolve(base), resolve(path)];
	return b === a || b.startsWith(a.endsWith(sep) ? a : `${a}${sep}`);
};

interface Held {
	id: string;
	refusal: RefusedPathError;
	stillRefused: () => boolean;
}

/** The refusals the guard has raised and that still hold. */
export class RefusalLedger {
	private readonly held = new Map<string, Held>();
	/** Stops listening. */
	readonly close = onRefusal((refusal, stillRefused) => {
		if (!INSTEAD[refusal.area]) return;
		const { root, link, path } = refusal.facts;
		// One notice for one link, however many paths run through it.
		const key = JSON.stringify([refusal.area, root, link ?? path]);
		const id = this.held.get(key)?.id ?? nextId();
		this.held.delete(key);
		this.held.set(key, { id, refusal, stillRefused });
		const oldest = this.held.keys().next().value;
		if (this.held.size > KEPT && oldest !== undefined) this.held.delete(oldest);
	});

	/** What is left out of the project kept in `folders`. */
	notices(project: string, folders: readonly string[]): DeskNotice[] {
		const out: DeskNotice[] = [];
		for (const [key, entry] of this.held) {
			const root = entry.refusal.facts.root;
			if (!root || !folders.some((f) => within(f, root))) continue;
			if (!entry.stillRefused()) {
				this.held.delete(key);
				continue;
			}
			out.push({
				id: entry.id,
				kind: "left-out",
				project,
				message: entry.refusal.message,
				consequence: INSTEAD[entry.refusal.area] as string,
				quotes: refusalView(entry.refusal)?.quotes ?? [],
			});
		}
		return out;
	}
}
