import type { ProjectDbHandle } from "@mfw/db/client";
import { engineKv } from "@mfw/db/schema";
import { eq } from "drizzle-orm";
import {
	checkKey,
	checksOf,
	type LineageSource,
	type TaskBaseline,
	vouched,
} from "./checks-baseline.ts";
import type { VerificationPlan } from "./tasks/types.ts";

/**
 * What the next task of a recurring definition (`lifetime`, or a trigger's
 * `create_task`) takes over from the one before: only the checks the owner
 * accepted on it. The definition's own checks are on the new card anyway, so
 * nothing else of the old card is copied.
 *
 * A check the definition has since dropped goes too, when the drop is the
 * owner's: they edit the file themselves, and a trigger changed by anyone is
 * inert until they arm it again. A lifetime definition can also be changed by
 * a landing, an agent's among them. After one touched those files, a drop
 * cannot be told to be the owner's, and the check is kept.
 */

const templateKey = (defId: string) => `recurring_template:${defId}`;
const LANDED_KEY = "recurring_definitions_landed";
const DEFINITIONS = ".mfw/lifetime/";

type Template = { keys: string[]; at: number };

const valueAt = async (handle: ProjectDbHandle, key: string) => {
	const [row] = await handle.db
		.select()
		.from(engineKv)
		.where(eq(engineKv.key, key));
	return row?.value as Record<string, unknown> | undefined;
};

const put = (
	handle: ProjectDbHandle,
	key: string,
	value: Record<string, unknown>,
) =>
	handle.withTx(async (tx) => {
		await tx
			.insert(engineKv)
			.values({ key, value, updatedAt: new Date() })
			.onConflictDoUpdate({
				target: engineKv.key,
				set: { value, updatedAt: new Date() },
			});
	});

/** A landing changed these files; null when what it changed cannot be told. */
export async function noteLandedDefinitions(
	handle: ProjectDbHandle,
	paths: readonly string[] | null,
	at = Date.now(),
): Promise<void> {
	if (paths && !paths.some((p) => p.toLowerCase().startsWith(DEFINITIONS)))
		return;
	await put(handle, LANDED_KEY, { at });
}

/** The previous task as a source of the next one's checks. */
export async function recurringSource(
	handle: ProjectDbHandle,
	defId: string,
	template: VerificationPlan | null,
	previous: TaskBaseline,
): Promise<LineageSource> {
	const before = (await valueAt(handle, templateKey(defId))) as
		| Partial<Template>
		| undefined;
	const landed = (await valueAt(handle, LANDED_KEY)) as
		| { at?: number }
		| undefined;
	const now = new Set(checksOf(template).map(checkKey));
	const theirs =
		typeof before?.at === "number" &&
		!(typeof landed?.at === "number" && landed.at >= before.at);
	const dropped = new Set(
		theirs ? (before?.keys ?? []).filter((key) => !now.has(key)) : [],
	);
	const required = vouched(previous).filter((c) => !dropped.has(checkKey(c)));
	return {
		plan: null,
		baseline: { ...previous, required, unvouched: [] },
	};
}

/** The definition's checks as the task just made from it had them. */
export const noteTemplate = (
	handle: ProjectDbHandle,
	defId: string,
	template: VerificationPlan | null,
	at = Date.now(),
) =>
	put(handle, templateKey(defId), {
		keys: checksOf(template).map(checkKey),
		at,
	});
