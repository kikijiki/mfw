import type { InboxItem, RedFor } from "@mfw/daemon/inbox";
import { sanitizeData } from "@mfw/daemon/lead/quote-data";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import type { RouterOutputs } from "../../lib/trpc";
import { useTRPC } from "../../lib/trpc";
import { Button } from "../ui/Button";
import { noteError } from "./deskError";
import { Revealed } from "./Revealed";

/**
 * "Stop requiring this check", on the red branch's note: the owner's one action
 * that ends a red branch besides a pass the sweep sees. Before the owner
 * confirms, the note shows the whole check and every place it is required, with
 * their count. A check is drawn whole, with every unseen character named
 * (`Revealed`), and its exit code outside the frame, where no command can write
 * it. Titles and file names are data, in quotes; every sentence is the host's.
 */

export type StopView = NonNullable<
	RouterOutputs["tasks"]["stopRequiringPreview"]
>;
type Places = NonNullable<StopView["places"]>;
type Status = Places["tasks"][number]["status"];

export const STOP_LABEL = "Stop requiring this check";
export const STOP_CONFIRM = "Confirm: stop requiring it";
export const STOP_KEEP = "Keep requiring it";
export const STOP_LOOKING = "Looking up everywhere it is required…";
export const STOP_EARLIER =
	"An earlier version of mfw marked the branch red for this, and I cannot find the check it names any more, so I cannot run it. Stopping ends only that mark.";
export const STOP_NOT_YET =
	"I have not swept since the upgrade. After my next sweep you can stop it here.";
export const STOP_ONLY =
	"Only this command with this expected exit code. Every other check stays as it is.";
export const STOP_AFTER =
	"Whatever gets this check afterwards has to pass it. You can write it again; the lead and a draft’s expansion cannot add it back.";

const COLUMN: Record<Status, string> = {
	backlog: "in the backlog",
	ready: "queued",
	in_progress: "being worked on",
	review: "in review",
	done: "closed",
	blocked: "blocked",
	draft: "a draft",
	archived: "archived",
};

const count = (n: number, one: string, many: string) =>
	`${n} ${n === 1 ? one : many}`;

/** How many places the one action ends it in. */
export const placeCount = (places: Places): number =>
	(places.project ? 1 : 0) +
	places.tasks.length +
	places.unreadable.length +
	places.definitions.length;

export const countLine = (n: number) =>
	n === 0
		? "Nothing requires it any more."
		: `Stopping it ends it in ${count(n, "place", "places")}:`;

export const othersLine = (n: number) =>
	n === 0
		? "The branch is red for nothing else, so the pause ends at once."
		: `The branch stays red for ${count(n, "other thing", "other things")} it is red for.`;

const Quoted = ({ value }: { value: string }) => (
	<bdi>“{sanitizeData(value, 200)}”</bdi>
);

/** The check the branch is red for, as the owner reads it before stopping it. */
const CheckBlock = ({ line }: { line: RedFor["lines"][number] }) => (
	<figure className="dk-quote dk-command" data-by="repo">
		<figcaption>
			{line.kind === "files" ? "Files that must exist" : "The command"}
			{line.exit === undefined ? null : (
				<span data-testid="stop-exit">
					{` It must exit with code ${line.exit}.`}
				</span>
			)}
		</figcaption>
		<blockquote>
			<bdi dir="ltr" data-testid="stop-command">
				“<Revealed value={line.value} />”
			</bdi>
		</blockquote>
	</figure>
);

function PlaceList({ places }: { places: Places }) {
	return (
		<div className="dk-stop__places" data-testid="stop-places">
			<p>{countLine(placeCount(places))}</p>
			{places.project ? (
				<p>The project’s checks: no task’s merge has to pass it any more.</p>
			) : null}
			{places.tasks.length > 0 ? (
				<>
					<p>
						{count(places.tasks.length, "task", "tasks")}.{" "}
						{places.tasks.length === 1
							? "Its card, and what you accepted for it, are rewritten without it:"
							: "Their cards, and what you accepted for them, are rewritten without it:"}
					</p>
					<ul>
						{places.tasks.map((t) => (
							<li key={t.id}>
								<Quoted value={t.title} />, {COLUMN[t.status]}
							</li>
						))}
					</ul>
				</>
			) : null}
			{places.unreadable.length > 0 ? (
				<>
					<p>
						{count(places.unreadable.length, "card", "cards")} that cannot be
						read, which may list it.{" "}
						{places.unreadable.length === 1
							? "It is not written, and goes without it until you write its checks here:"
							: "They are not written, and go without it until you write their checks here:"}
					</p>
					<ul>
						{places.unreadable.map((card) => (
							<li key={card.id}>
								<Quoted value={card.file} />
							</li>
						))}
					</ul>
				</>
			) : null}
			{places.definitions.length > 0 ? (
				<>
					<p>
						{count(
							places.definitions.length,
							"recurring definition",
							"recurring definitions",
						)}
						.{" "}
						{places.definitions.length === 1
							? "Its file is not written; the tasks made from it go without it:"
							: "Their files are not written; the tasks made from them go without it:"}
					</p>
					<ul>
						{places.definitions.map((d) => (
							<li key={d.id}>
								{d.title === null ? "one whose file cannot be read, " : null}
								<Quoted value={d.title ?? d.defId} />
								{d.kind === "trigger" ? ", a trigger" : null}
							</li>
						))}
					</ul>
				</>
			) : null}
		</div>
	);
}

export interface StopRequiringViewProps {
	items: readonly RedFor[];
	/** The one whose confirmation is open. */
	open: string | null;
	/** What stopping it would end; undefined while it is looked up. */
	view: StopView | null | undefined;
	pending: boolean;
	/** What the host says of a refusal. */
	failed: string | null;
	offline: boolean;
	onOpen: (key: string | null) => void;
	onConfirm: (key: string) => void;
}

export function StopRequiringView({
	items,
	open,
	view,
	pending,
	failed,
	offline,
	onOpen,
	onConfirm,
}: StopRequiringViewProps) {
	return (
		<section className="dk-stop" aria-label="What the branch is red for">
			<ul className="dk-stop__items">
				{items.map((item) => (
					<li key={item.key} className="dk-stop__item">
						{item.earlier ? (
							<p>
								{item.earlier.title === null ? (
									"A task that is gone"
								) : (
									<Quoted value={item.earlier.title} />
								)}
								: <Quoted value={item.earlier.detail} />
							</p>
						) : (
							// One check is drawn as one line of each kind.
							item.lines.map((line) => (
								<CheckBlock key={line.kind} line={line} />
							))
						)}
						{item.earlier && !item.earlier.unfound ? (
							<p>{STOP_NOT_YET}</p>
						) : open === item.key ? (
							<div className="dk-stop__confirm" data-testid="stop-confirm">
								{view === undefined ? (
									<p role="status">{STOP_LOOKING}</p>
								) : view === null ? (
									<p>The branch is not red for this any more.</p>
								) : view.places ? (
									<>
										<PlaceList places={view.places} />
										<p>{STOP_ONLY}</p>
										<p>{STOP_AFTER}</p>
										<p>{othersLine(view.others)}</p>
									</>
								) : (
									<>
										<p>{STOP_EARLIER}</p>
										<p>{othersLine(view.others)}</p>
									</>
								)}
								<div className="dk-stop__buttons">
									<Button
										variant="danger"
										size="sm"
										pending={pending}
										disabled={offline || !view}
										onClick={() => onConfirm(item.key)}
									>
										{STOP_CONFIRM}
									</Button>
									<Button variant="link" size="sm" onClick={() => onOpen(null)}>
										{STOP_KEEP}
									</Button>
								</div>
							</div>
						) : (
							<Button
								size="sm"
								disabled={offline}
								onClick={() => onOpen(item.key)}
							>
								{STOP_LABEL}
							</Button>
						)}
					</li>
				))}
			</ul>
			{failed ? (
				<p className="dk-note__error" role="alert">
					{failed}
				</p>
			) : null}
		</section>
	);
}

export function StopRequiring({
	item,
	offline,
}: {
	item: InboxItem;
	offline: boolean;
}) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const [open, setOpen] = useState<string | null>(null);
	const preview = useQuery({
		...trpc.tasks.stopRequiringPreview.queryOptions({
			project: item.project,
			key: open ?? "",
		}),
		enabled: open !== null,
		// What is confirmed is what is there now, not what was.
		gcTime: 0,
		staleTime: 0,
	});
	const stop = useMutation(
		trpc.tasks.stopRequiring.mutationOptions({
			// Said in place, in the host's words.
			meta: { toast: false },
			onSettled: () => {
				setOpen(null);
				void queryClient.invalidateQueries(trpc.inbox.list.queryFilter());
				void queryClient.invalidateQueries(trpc.tasks.pathFilter());
				void queryClient.invalidateQueries(trpc.lead.glance.queryFilter());
			},
		}),
	);
	const failed = stop.error ?? preview.error;
	return (
		<StopRequiringView
			items={item.redFor ?? []}
			open={open}
			view={preview.data}
			pending={stop.isPending}
			failed={failed ? noteError(failed) : null}
			offline={offline}
			onOpen={(key) => {
				stop.reset();
				setOpen(key);
			}}
			onConfirm={(key) => stop.mutate({ project: item.project, key })}
		/>
	);
}
