import type { TaskStatus } from "@mfw/core/types";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useState } from "react";
import { useTRPC } from "../../lib/trpc";
import { Input } from "../ui/Form";
import { dataLabel, dataTitle } from "./data";

export interface FoundCard {
	id: string;
	title: string;
	path: string;
	status: TaskStatus;
}

/** The host's status word for a card, plainly. */
export const STATUS_WORD: Record<TaskStatus, string> = {
	draft: "draft",
	backlog: "backlog",
	ready: "ready",
	in_progress: "in progress",
	blocked: "blocked",
	review: "in review",
	done: "done",
	archived: "archived",
};

/**
 * One search result's words. The title and the path are someone's words (not
 * cleaned by `lead.plan`, which this search does not go through), so they are
 * sanitised here and drawn inside quote frames.
 */
export function FoundText({ hit }: { hit: FoundCard }) {
	const path = dataLabel(hit.path, 80);
	return (
		<>
			<b>
				<q className="dk-said">{dataTitle(hit.title)}</q>
			</b>
			<small>
				{path ? (
					<>
						<q className="dk-said">{path}</q>
						{" · "}
					</>
				) : null}
				{hit.id} · {STATUS_WORD[hit.status]}
			</small>
		</>
	);
}

/** Cards that are not finished: the ones the plan's `now` lens can draw. */
export const isOpenStatus = (s: TaskStatus) => s !== "done" && s !== "archived";

function useDebounced<T>(value: T, ms: number): T {
	const [v, setV] = useState(value);
	useEffect(() => {
		const t = setTimeout(() => setV(value), ms);
		return () => clearTimeout(t);
	}, [value, ms]);
	return v;
}

/**
 * "Find a card, then I'll point": a search box over `tasks.search` (best
 * matches first, each with where it sits). Choosing a result is the caller's
 * move (jump to the right lens, draw the circle). Titles and paths are data
 * and are printed as text.
 */
export function PlanFind({
	project,
	onPick,
}: {
	project: string;
	onPick: (hit: FoundCard) => void;
}) {
	const trpc = useTRPC();
	const id = useId();
	const [text, setText] = useState("");
	const [open, setOpen] = useState(false);
	const q = useDebounced(text.trim(), 180);
	const enabled = q.length >= 2;
	const hits = useQuery({
		...trpc.tasks.search.queryOptions({ project, q, limit: 8 }),
		enabled,
	});
	const rows = enabled ? (hits.data ?? []) : [];
	const showList = open && enabled;

	const pick = (hit: FoundCard) => {
		setOpen(false);
		setText("");
		onPick(hit);
	};

	return (
		<div className="dk-pfind">
			<Input
				id={`${id}-find`}
				className="dk-pfind__input"
				variant="find"
				type="search"
				role="combobox"
				aria-expanded={showList}
				aria-controls={`${id}-list`}
				aria-label="Find a card and point at it"
				placeholder="Find a card, then I’ll point"
				autoComplete="off"
				value={text}
				onChange={(e) => {
					setText(e.target.value);
					setOpen(true);
				}}
				onFocus={() => setOpen(true)}
				onKeyDown={(e) => {
					if (e.key === "Enter" && rows[0]) {
						e.preventDefault();
						pick(rows[0]);
					} else if (e.key === "Escape") {
						setOpen(false);
					} else if (e.key === "ArrowDown") {
						e.preventDefault();
						document.getElementById(`${id}-0`)?.focus();
					}
				}}
			/>
			{showList ? (
				<ul
					id={`${id}-list`}
					className="dk-pfind__list"
					aria-label="Cards that match"
				>
					{hits.isFetching && rows.length === 0 ? (
						<li className="dk-pfind__none">Looking…</li>
					) : rows.length === 0 ? (
						<li className="dk-pfind__none">Nothing by that name.</li>
					) : (
						rows.map((h, i) => (
							<li key={h.id}>
								<button
									type="button"
									id={`${id}-${i}`}
									className="dk-pfind__hit"
									onClick={() => pick(h)}
									onKeyDown={(e) => {
										const next = (d: number) =>
											document.getElementById(`${id}-${i + d}`)?.focus();
										if (e.key === "ArrowDown") {
											e.preventDefault();
											next(1);
										} else if (e.key === "ArrowUp") {
											e.preventDefault();
											if (i === 0)
												document.getElementById(`${id}-find`)?.focus();
											else next(-1);
										} else if (e.key === "Escape") {
											setOpen(false);
											document.getElementById(`${id}-find`)?.focus();
										}
									}}
								>
									<FoundText hit={h} />
								</button>
							</li>
						))
					)}
				</ul>
			) : null}
		</div>
	);
}
