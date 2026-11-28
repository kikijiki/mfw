import { createHash } from "node:crypto";
import { stableJson } from "./check-policy.ts";

/**
 * What a task asks for, as one digest: its title, its description, its spec,
 * its acceptance criteria, its own verification plan, its kind and which tasks
 * are its children. Everything else on a card (labels, priority, claims,
 * status) leaves it alone. Criterion ids are left out: they name an item, they
 * ask nothing. The project's part of the checks is `check-policy.ts`.
 */
export function taskSubstance(task: {
	title: string;
	body: string;
	criteria: readonly { text: string; checked: boolean }[];
	spec: string;
	verification: unknown;
	type: string;
	children: readonly string[];
}): string {
	return createHash("sha256")
		.update(
			stableJson([
				task.title,
				task.body,
				task.criteria.map((c) => [c.text, c.checked]),
				task.spec,
				task.verification ?? null,
				task.type,
				[...task.children].sort(),
			]),
		)
		.digest("hex");
}
