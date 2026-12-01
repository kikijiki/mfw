/**
 * What a check said about board.yaml. The error's message is mfw's fixed
 * sentence; which setting is wrong, and why, is in what was said.
 */

import { BoardConfigError } from "../../src/config.ts";

/** What was said in the `BoardConfigError` that `run` throws. */
export function configSaid(run: () => unknown): string {
	try {
		run();
	} catch (e) {
		if (e instanceof BoardConfigError) return e.facts.said ?? "";
		throw e;
	}
	throw new Error("no error was thrown");
}

/** The same, for a call that rejects. */
export async function configSaidBy(call: Promise<unknown>): Promise<string> {
	try {
		await call;
	} catch (e) {
		if (e instanceof BoardConfigError) return e.facts.said ?? "";
		throw e;
	}
	throw new Error("no error was thrown");
}
