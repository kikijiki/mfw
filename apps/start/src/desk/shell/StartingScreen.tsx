import type { ProjectCheckView, StartingView } from "@mfw/daemon/boot-progress";
import { quoteName } from "@mfw/daemon/lead/quote-data";
import { createContext, useContext } from "react";
import { formatDuration } from "../../lib/format";
import { RefusalQuotes } from "../../lib/RefusalQuotes";

const NAME_CHARS = 120;

const lasting = (seconds: number | null) =>
	formatDuration((seconds ?? 0) * 1000);

function standing(project: ProjectCheckView): string {
	switch (project.state) {
		case "waiting":
			return "Waiting its turn";
		case "checking":
			return project.opening
				? `Opening its board and records, ${lasting(project.seconds)} so far`
				: `Checking its repository and large-file stores, ${lasting(project.seconds)} so far`;
		case "checked":
			return project.seconds
				? `Checked in ${lasting(project.seconds)}. It opens with the others.`
				: "Checked. It opens with the others.";
		case "failed":
			return "Did not open.";
	}
}

const CHECKING = {
	title: "I’m still checking your projects",
	held: "Until every project has been looked at I start nothing new, merge nothing and show nothing new about any of them. Anything left running from before this start keeps running, and I’m not watching it yet.",
};

/** What is said in each stage: only the checks hold everything back. */
const STAGE: Record<
	StartingView["stage"],
	{ title: string; held: string; now: string }
> = {
	preparing: {
		...CHECKING,
		now: "First I’m reading this machine’s own records.",
	},
	checking: { ...CHECKING, now: "I check one project at a time." },
	finishing: {
		title: "I’m getting your desk ready",
		held: "Every project has been looked at. The ones that opened start working as I get to them, and the desk shows them when I’m ready.",
		now: "I’m picking up what was in flight.",
	},
};

const GONE = {
	title: "I can’t reach mfw",
	held: "I’m not getting an answer from it, so I can’t tell you where its start stands.",
	todo: "Look whether mfw is still running, and start it if it isn’t. Its log names the project it was last checking. If you stopped it to take a project out of config.json, save the file and then start it.",
	asking: "This page keeps asking, and carries on by itself when mfw answers.",
};

/** What the browser's tab says over the starting screen as a page of its own. */
export const startingTab = (gone: boolean): string =>
	gone ? "Can’t reach mfw" : "Still starting · mfw";

function Name({ of }: { of: string }) {
	const name = quoteName(of, NAME_CHARS);
	return name ? (
		<q className="dk-starting__name">{name}</q>
	) : (
		<span>A project with no name I can show</span>
	);
}

function ProjectRow({ project }: { project: ProjectCheckView }) {
	return (
		<li className="dk-starting__project" data-state={project.state}>
			<p>
				<Name of={project.name} />{" "}
				<span className="dk-starting__standing">{standing(project)}</span>
			</p>
			{project.notice && (
				<>
					<p>
						{project.notice.message} {project.notice.consequence}
					</p>
					<RefusalQuotes quotes={project.notice.quotes} />
				</>
			)}
		</li>
	);
}

/**
 * What to do about a check that never ends, and what that costs. Each cost was
 * seen to happen through a real boot (`boot-left-out.test.ts`).
 */
function WayOut() {
	return (
		<>
			<p>
				A project with large stores takes a while, and the ones after it wait
				for it. If one check never ends: stop mfw, take that project out of
				config.json (keep a copy of its entry to put it back), and start mfw
				again. The others then open without it.
			</p>
			<p>What that costs while it is out:</p>
			<ul className="dk-starting__costs">
				<li>
					Anything of it that is still running goes on, and I neither watch it
					nor stop it.
				</li>
				<li>
					What I had already counted of its spending stays in machine-wide
					budgets until their window ends. What it spends meanwhile is not
					counted, so those budgets can be overrun without my noticing.
				</li>
				<li>
					A RunPod Pod it still has is not deleted, even past its limits, so
					RunPod goes on charging for it. While one is running, I rent no new
					Pod for any project.
				</li>
			</ul>
		</>
	);
}

/** What follows the headline, on the starting screen and in the opened strip. */
function Rest({ view, gone }: OpenStart) {
	return (
		<>
			{gone ? (
				<p role="alert">{GONE.todo}</p>
			) : view ? (
				<>
					<p role="status">{STAGE[view.stage].now}</p>
					<p className="dk-starting__since">
						{lasting(view.seconds)} since the start.
					</p>
					<ol className="dk-starting__list">
						{view.projects.map((project, at) => (
							// By place: two entries may share a name, and the list never reorders.
							// biome-ignore lint/suspicious/noArrayIndexKey: a fixed list
							<ProjectRow key={at} project={project} />
						))}
					</ol>
					{view.stage === "checking" && <WayOut />}
				</>
			) : (
				<p role="status">Asking where it stands.</p>
			)}
			<p className="dk-starting__since">
				{gone
					? GONE.asking
					: "This page asks again by itself, and carries on when I’m ready."}
			</p>
		</>
	);
}

/** What is said for where it stands. Before the first answer: a start begins with the checks. */
const saying = (view: StartingView | null, gone: boolean) =>
	gone ? GONE : view ? STAGE[view.stage] : CHECKING;

/**
 * The page while the server is still starting: what is held back, where each
 * project's check stands and for how long, why one did not open, and what to do
 * about one that never ends. `view` is null until the first answer. Once the
 * server stops answering (`gone`), nothing of the last answer is shown: it may
 * no longer be true.
 */
export function StartingScreen({
	view,
	gone = false,
}: Omit<OpenStart, "gone"> & { gone?: boolean }) {
	const said = saying(view, gone);
	return (
		<main className="dk-starting">
			<div className="dk-paper dk-starting__note">
				<h1 className="dk-starting__title">{said.title}</h1>
				<p>{said.held}</p>
				<Rest view={view} gone={gone} />
			</div>
		</main>
	);
}

/** Where a start stands under a desk that is already open. */
export interface OpenStart {
	view: StartingView | null;
	/** The server stopped answering. */
	gone: boolean;
}

export const OpenDeskStart = createContext<OpenStart | null>(null);

/** Whether the server under this open desk answers, and says it is starting. */
export function useStartingUp(): boolean {
	const start = useContext(OpenDeskStart);
	return start !== null && !start.gone;
}

/** The one line of a start that is read without opening anything. */
function Now({ view }: { view: StartingView }) {
	const project = view.projects.find((p) => p.state === "checking");
	if (view.stage !== "checking" || !project) return STAGE[view.stage].now;
	return (
		<>
			<Name of={project.name} /> {standing(project)}
		</>
	);
}

/**
 * Over a desk that is already open: the start in one row of it, which covers
 * nothing and asks for nothing. Opened, it holds what the starting screen holds.
 */
export function StartingStrip({ view, gone }: OpenStart) {
	const said = saying(view, gone);
	return (
		<section
			className="dk-startstrip"
			aria-label={gone ? "mfw cannot be reached" : "mfw is starting"}
			data-gone={gone || undefined}
		>
			<details>
				<summary>
					<span className="dk-startstrip__said">
						{/* Announced under a dialog too: it leaves live regions readable. */}
						<strong role="status" aria-live="polite">
							{said.title}
						</strong>{" "}
						<span>{gone || !view ? GONE.held : <Now view={view} />}</span>
					</span>
					<span className="dk-startstrip__more">
						{gone ? "What to do" : "Details"}
					</span>
				</summary>
				<div className="dk-startstrip__body">
					{gone ? null : <p>{said.held}</p>}
					<Rest view={view} gone={gone} />
				</div>
			</details>
		</section>
	);
}
