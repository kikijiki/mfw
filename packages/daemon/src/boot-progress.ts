/**
 * Where a start is, so that the server can say so while it is still going: boot
 * opens the projects one at a time, a check reads the large-file stores, and
 * nothing is served from the engine before the last one. Boot reports here and
 * the server reads. Nothing is decided here.
 */

import type { DeskNotice } from "./desk-notices.ts";

/** Before the first check, during the checks, and after the last one. */
export type StartStage = "preparing" | "checking" | "finishing";

export interface ProjectCheckView {
	/** The project's own name, from mfw's settings. */
	name: string;
	state: "waiting" | "checking" | "checked" | "failed";
	/** While checking: the repository and its stores are through, and the project is being opened. */
	opening: boolean;
	/** How long this project's check has taken, or took. Null while it waits. */
	seconds: number | null;
	/** Why it did not open, with the way out: the notice its desk shows afterwards. */
	notice: DeskNotice | null;
}

export interface StartingView {
	stage: StartStage;
	/** Since the start began. */
	seconds: number;
	projects: ProjectCheckView[];
}

/** One project's check, as boot reports it. */
export interface ProjectCheck {
	repositoryChecked(): void;
	passed(): void;
	failed(notice: DeskNotice): void;
}

interface Entry extends Omit<ProjectCheckView, "seconds"> {
	began: number | null;
	ended: number | null;
}

export class BootProgress {
	private readonly began: number;
	private stage: StartStage = "preparing";
	private entries: Entry[] = [];
	private listed = false;

	constructor(private readonly now: () => number = () => performance.now()) {
		this.began = now();
	}

	/** The configured projects, in the order they will be checked. */
	list(names: readonly string[]): void {
		this.listed = true;
		this.entries = names.map((name) => ({
			name,
			state: "waiting",
			opening: false,
			began: null,
			ended: null,
			notice: null,
		}));
	}

	/** The list is in and it is empty: this start has no project to check. */
	get nothingToCheck(): boolean {
		return this.listed && this.entries.length === 0;
	}

	/** The check of the project at `index` in the list begins. By place: two entries may share a name. */
	check(index: number): ProjectCheck {
		this.stage = "checking";
		const entry = this.entries[index] as Entry;
		entry.state = "checking";
		entry.began = this.now();
		const end = (state: "checked" | "failed", notice: DeskNotice | null) => {
			Object.assign(entry, { state, notice, opening: false });
			entry.ended = this.now();
		};
		return {
			repositoryChecked: () => {
				entry.opening = true;
			},
			passed: () => end("checked", null),
			failed: (notice) => end("failed", notice),
		};
	}

	/** Every project has been looked at; what was in flight is being recovered. */
	finishing(): void {
		this.stage = "finishing";
	}

	view(): StartingView {
		const now = this.now();
		const since = (from: number, to: number) => Math.floor((to - from) / 1000);
		return {
			stage: this.stage,
			seconds: since(this.began, now),
			projects: this.entries.map(({ began, ended, ...entry }) => ({
				...entry,
				seconds: began === null ? null : since(began, ended ?? now),
			})),
		};
	}
}
