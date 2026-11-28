import type { VerificationPlan } from "@mfw/daemon/tasks/types";

/**
 * What the checks edited here do and do not protect, said where they are
 * edited. Host-written throughout: no check text is repeated in it.
 */
export const PROTECTS = [
	"These project checks are the least every merge without your click has to pass.",
	"A task’s own check stays with that task, and with the tasks split off it, combined from it, filed under it or followed up from it. It does not stay with the work: the lead can create an unlinked task for the same work, and that task does not carry it.",
] as const;

/** Said of a project whose checks look only for a difference. */
export const ONLY_DEFAULT =
	"Only “something changed” is checked. Add your test command so unattended merges are protected.";

/** Whether the checks are no more than "the diff is not empty", or none. */
export const onlySomethingChanged = (checks: VerificationPlan | null) =>
	(checks?.checks ?? []).every((c) => "diff_against_base" in c);

export function ChecksProtection({
	checks,
}: {
	checks: VerificationPlan | null;
}) {
	return (
		<div
			className="mt-2 flex flex-col gap-1"
			data-testid="checks-protection"
			style={{ color: "var(--mfw-fg-muted)" }}
		>
			{onlySomethingChanged(checks) ? (
				<p role="note" style={{ color: "var(--mfw-fg)" }}>
					{ONLY_DEFAULT}
				</p>
			) : null}
			{PROTECTS.map((line) => (
				<p key={line}>{line}</p>
			))}
		</div>
	);
}
