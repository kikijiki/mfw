import { CHECK_AUTHORS, shownPieces } from "@mfw/daemon/landing-checks";
import { TriangleAlert } from "lucide-react";
import { useState } from "react";

import { Panel } from "../../components/Page";
import type { RouterOutputs } from "../../lib/trpc";

/**
 * The checks an approval would carry, as the review screen shows them. A
 * command or a path is someone's data: it sits in its own quoted box, with
 * every character that is not plain ASCII named by its code, so no letter
 * passes for another and none is unseen. The expected exit code is outside the
 * box, where no command can write it. Nothing is cut short, since this is what
 * the owner approves. What will run comes first.
 */

export type CheckPlan = NonNullable<
	RouterOutputs["review"]["bundle"]["checkPlan"]
>;
type CheckLine = CheckPlan["willRun"][number];

export const CHANGED_HEADING = "The checks changed since this run was verified";
/** With no passing verification on record, nothing is called verified. */
const CHANGED_SINCE_START = "The checks changed since this run started";
export const CHANGED_SINCE_ACCEPTED =
	"The checks changed since you last accepted them";
export const NEVER_ACCEPTED = "You have not accepted these checks";
const UNRECORDED_HEADING = "Read these checks before you approve";
export const UNRECORDED =
	"mfw kept no record of the checks of this run. Read the ones below before you approve.";
export const UNKNOWN_AUTHOR = "mfw does not know who wrote these.";
/** What your approval does, where it leaves out something you accepted. */
export const BECOMES_ACCEPTED =
	"Approving runs the checks shown here for this task, and they become what you accept for it.";
/** And what it does not do to the project's own checks. */
export const PROJECT_NOT_ACCEPTED =
	"The project’s checks are not ones you accepted, and that affects every task in this project. Approving here lands this task under the checks shown and accepts nothing for the others: do that in the project’s settings.";

/** Whether approving changes what the owner has accepted. */
const unaccepted = (plan: CheckPlan): boolean =>
	plan.since === "accepted" || plan.since === "never";

const headingOf = (plan: CheckPlan): string => {
	if (plan.since === "never") return NEVER_ACCEPTED;
	if (plan.since === "accepted") return CHANGED_SINCE_ACCEPTED;
	if (plan.unrecorded) return UNRECORDED_HEADING;
	return plan.since === "verified" ? CHANGED_HEADING : CHANGED_SINCE_START;
};

const EARLIER: Record<CheckPlan["since"], string> = {
	accepted: "You last accepted",
	never: "",
	verified: "Verified under",
	started: "At the start",
};

const KIND: Record<CheckLine["kind"], string> = {
	run: "Run",
	files: "Files that must exist",
	diff: "Diff against the base commit",
	prefix: "Started through",
};

/** `YYYY-MM-DD HH:MM UTC`: the same on the server and in any browser. */
const when = (at: number): string =>
	`${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC`;

/** A value as data: plain ASCII as it is, everything else marked. */
function Value({ value }: { value: string }) {
	return (
		<>
			{shownPieces(value).map((piece, i) =>
				piece.code === null ? (
					piece.text
				) : (
					<mark
						// The pieces of one value, read whole and never reordered.
						// biome-ignore lint/suspicious/noArrayIndexKey: two may read alike
						key={i}
						data-code={piece.code}
						style={{
							background: "var(--mfw-bg-hover)",
							color: "var(--mfw-warn)",
							outline: "1px solid var(--mfw-warn)",
						}}
					>
						{piece.text}[{piece.code}]
					</mark>
				),
			)}
		</>
	);
}

export function Lines({ lines }: { lines: CheckLine[] }) {
	if (lines.length === 0)
		return <p style={{ color: "var(--mfw-fg-muted)" }}>No checks.</p>;
	return (
		<ul className="flex min-w-0 flex-col gap-1">
			{lines.map((line, i) => (
				// The list is read whole and never reordered.
				// biome-ignore lint/suspicious/noArrayIndexKey: two checks may read alike
				<li key={i} className="flex min-w-0 flex-col">
					<span style={{ color: "var(--mfw-fg-muted)" }}>
						{KIND[line.kind]}
						{line.exit === undefined ? null : (
							<span data-testid="check-exit">
								{" "}
								(must exit with code {line.exit})
							</span>
						)}
					</span>
					<bdi
						// Whole, with no scroll of its own: a second line nobody
						// scrolls to would be approved unread.
						className="mfw-num block min-w-0 border-l-2 p-1 whitespace-pre-wrap"
						dir="ltr"
						data-testid="check-value"
						style={{
							background: "var(--mfw-bg-inset)",
							borderColor: "var(--mfw-border)",
							borderRadius: "var(--mfw-radius-sm)",
							overflowWrap: "anywhere",
						}}
					>
						“<Value value={line.value} />”
					</bdi>
				</li>
			))}
		</ul>
	);
}

/** The owner's tick that they read the new checks, and the set it was for. */
export interface ReadTick {
	key: string | null;
	on: boolean;
}

/** Everything the owner is asked to have read: any of it moved is another set. */
export const readKeyOf = (taskId: string, plan: CheckPlan): string =>
	JSON.stringify([taskId, plan.hash, plan.willRun, plan.was]);

/** The tick as it stands for the checks on screen. It is for the set it was
 *  given on alone: any other, an earlier one come back included, starts bare. */
export const keptTick = (tick: ReadTick, key: string | null): ReadTick =>
	tick.key === key ? tick : { key, on: false };

/**
 * The owner's tick under the checks on screen, and whether Approve must still
 * wait for it. `readKey` is null where there is nothing to read. The tick is
 * cleared in the very render in which the set changes and that is kept, so a
 * set that comes back is read again, not ticked from before.
 */
export function useReadTick(readKey: string | null): {
	unread: boolean;
	setRead: (on: boolean) => void;
} {
	const [tick, setTick] = useState<ReadTick>({ key: null, on: false });
	const ticked = keptTick(tick, readKey);
	// Kept as it goes, so that a set that comes back is not ticked from before.
	if (ticked !== tick) setTick(ticked);
	return {
		unread: readKey !== null && !ticked.on,
		setRead: (on) => setTick({ key: readKey, on }),
	};
}

const sameLine = (a: CheckLine, b: CheckLine): boolean =>
	a.kind === b.kind && a.value === b.value && a.exit === b.exit;

/** The words of the box the owner ticks: how many of what would run the earlier
 *  checks did not have, or all of it where there are none to compare with. */
export function readWords(plan: CheckPlan): string {
	const before = [...(plan.was ?? [])];
	// One for one: a command listed twice where it was listed once is new once.
	const fresh = plan.willRun.filter((line) => {
		const at = before.findIndex((was) => sameLine(was, line));
		if (at >= 0) before.splice(at, 1);
		return at < 0;
	}).length;
	if (fresh === 0)
		return "I have read the checks above and what changed in them.";
	const [many, check] = fresh === 1 ? ["", "check"] : [`${fresh} `, "checks"];
	return `I have read the ${many}${plan.was ? "new or changed " : ""}${check} above.`;
}

/** Who changed the checks and when, as far as mfw knows. */
export function ChangedBy({
	change,
}: {
	change: CheckPlan["changes"][number];
}) {
	return (
		<>
			Changed by {CHECK_AUTHORS[change.by]}
			{change.at === null ? " (when is not known)" : `, ${when(change.at)}`}
		</>
	);
}

/**
 * What will run, then what it was, who changed it and when: drawn while the
 * owner has something to read before approving. Every command is whole and
 * wrapped in the page's own flow, and after the last of them is the box the
 * owner ticks to say they have read them.
 */
export function ChangedChecks({
	plan,
	read,
	onRead,
}: {
	plan: CheckPlan;
	read: boolean;
	onRead: (read: boolean) => void;
}) {
	return (
		<section
			role="alert"
			data-testid="checks-changed"
			aria-label={headingOf(plan)}
			className="flex shrink-0 flex-col gap-2 border p-3"
			style={{
				borderColor: "var(--mfw-warn)",
				borderRadius: "var(--mfw-radius-sm)",
				background: "var(--mfw-bg-raised)",
			}}
		>
			<h2 className="flex items-center gap-2 font-semibold">
				<TriangleAlert
					aria-hidden
					className="size-4 shrink-0"
					style={{ color: "var(--mfw-warn)" }}
				/>
				{headingOf(plan)}
			</h2>
			<div className="flex min-w-0 flex-col gap-3 md:flex-row">
				{/* First, so that a phone opens on it. */}
				<div className="min-w-0 flex-1" data-testid="checks-now">
					<h3 className="mb-1">Will run if you approve</h3>
					<Lines lines={plan.willRun} />
				</div>
				{plan.was ? (
					<div className="min-w-0 flex-1" data-testid="checks-was">
						<h3 className="mb-1">{EARLIER[plan.since]}</h3>
						<Lines lines={plan.was} />
					</div>
				) : null}
			</div>
			{plan.unrecorded ? <p>{UNRECORDED}</p> : null}
			{plan.since === "never" && plan.changes.length === 0 ? (
				<p style={{ color: "var(--mfw-fg-muted)" }}>{UNKNOWN_AUTHOR}</p>
			) : null}
			{unaccepted(plan) ? <p>{BECOMES_ACCEPTED}</p> : null}
			{plan.project === "unaccepted" ? (
				<p data-testid="checks-project">{PROJECT_NOT_ACCEPTED}</p>
			) : null}
			{plan.changes.length > 0 ? (
				<ul style={{ color: "var(--mfw-fg-muted)" }}>
					{plan.changes.map((change, i) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: an append-only list
						<li key={i}>
							<ChangedBy change={change} />
						</li>
					))}
				</ul>
			) : null}
			<label className="flex min-h-9 items-start gap-2 py-1">
				<input
					type="checkbox"
					data-testid="checks-read"
					className="mfw-focus mt-0.5 size-4 shrink-0"
					checked={read}
					onChange={(e) => onRead(e.target.checked)}
				/>
				<span>{readWords(plan)}</span>
			</label>
		</section>
	);
}

/** The side panel: what runs on the merge commit before the branch moves. */
export function LandingChecksPanel({ plan }: { plan: CheckPlan }) {
	return (
		<Panel title="Checks that run at landing">
			<Lines lines={plan.willRun} />
		</Panel>
	);
}
