import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { noteError } from "../../desk/lead/deskError";
import type { RouterOutputs } from "../../lib/trpc";
import { useTRPC } from "../../lib/trpc";
import { Lines } from "../review/CheckPlanPanel";

/**
 * Where the owner retires a check from an epic and everything under it, in one
 * action: also one that was taken off a card and is still required, which the
 * editor no longer shows. A check is data, drawn by the review screen's own
 * `Lines`; every sentence is the host's.
 */

export type HeldCheck = NonNullable<
	RouterOutputs["tasks"]["heldChecks"]
>[number];

export const HELD_TITLE = "Checks this task and the tasks under it are held to";
export const HELD_SCOPE =
	"Retiring one takes it off this task and every task under it, and new tasks filed here no longer get it. A merge you already approved still runs it. The project’s checks are not affected.";
export const RETIRE_LABEL = "Retire this check here and below";
export const RETIRE_CONFIRM = "Confirm: retire it";
export const RETIRE_CANCEL = "Keep it";

/** Which tasks hold one. */
export const holdersLine = (check: Pick<HeldCheck, "here" | "below">) => {
	const under = `${check.below} task${check.below === 1 ? "" : "s"} under it`;
	if (!check.here) return `Held by ${under}.`;
	return check.below === 0
		? "Held by this task."
		: `Held by this task and ${under}.`;
};

/** Drawn for an epic, and for any task with a check held below it. */
export const showsHeldChecks = (
	type: string,
	checks: readonly HeldCheck[],
): boolean =>
	checks.length > 0 && (type === "epic" || checks.some((c) => c.below > 0));

export function HeldChecksView({
	checks,
	armed,
	pending,
	error,
	onArm,
	onRetire,
}: {
	checks: readonly HeldCheck[];
	/** The check whose second press is awaited. */
	armed: string | null;
	pending: boolean;
	error: string | null;
	onArm: (key: string | null) => void;
	onRetire: (key: string) => void;
}) {
	return (
		<details className="mx-3 mt-3 shrink-0" data-testid="held-checks">
			<summary className="cursor-pointer">{HELD_TITLE}</summary>
			<p className="mt-1" style={{ color: "var(--mfw-fg-muted)" }}>
				{HELD_SCOPE}
			</p>
			<ul className="mt-2 flex min-w-0 flex-col gap-3">
				{checks.map((check) => (
					<li key={check.key} className="flex min-w-0 flex-col gap-1">
						<Lines lines={check.lines} />
						<span style={{ color: "var(--mfw-fg-muted)" }}>
							{holdersLine(check)}
						</span>
						<div className="flex flex-wrap gap-2">
							<Button
								size="sm"
								variant="outline"
								className="h-auto min-h-9 whitespace-normal"
								data-testid="retire-check"
								disabled={pending}
								onClick={() =>
									armed === check.key ? onRetire(check.key) : onArm(check.key)
								}
							>
								{armed === check.key ? RETIRE_CONFIRM : RETIRE_LABEL}
							</Button>
							{armed === check.key ? (
								<Button size="sm" variant="ghost" onClick={() => onArm(null)}>
									{RETIRE_CANCEL}
								</Button>
							) : null}
						</div>
					</li>
				))}
			</ul>
			{error ? (
				<p role="alert" style={{ color: "var(--mfw-critical)" }}>
					{error}
				</p>
			) : null}
		</details>
	);
}

export function HeldChecksPanel({
	project,
	taskId,
	type,
}: {
	project: string;
	taskId: string;
	type: string;
}) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const [armed, setArmed] = useState<string | null>(null);
	const held = useQuery(
		trpc.tasks.heldChecks.queryOptions({ project, id: taskId }),
	);
	const retire = useMutation(
		trpc.tasks.retireCheck.mutationOptions({
			// Said in place, in the host's words.
			meta: { toast: false },
			onSettled: () => {
				setArmed(null);
				void queryClient.invalidateQueries(trpc.tasks.pathFilter());
				void queryClient.invalidateQueries(trpc.inbox.list.queryFilter());
			},
		}),
	);
	const checks = held.data ?? [];
	if (!showsHeldChecks(type, checks)) return null;
	return (
		<HeldChecksView
			checks={checks}
			armed={armed}
			pending={retire.isPending}
			error={retire.error ? noteError(retire.error) : null}
			onArm={setArmed}
			onRetire={(key) => retire.mutate({ project, id: taskId, key })}
		/>
	);
}
