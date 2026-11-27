/**
 * The old pages, mounted inside the lead's screen while their rebuilt
 * versions do not exist. EVERYTHING in this directory is temporary and is the
 * only code under `desk/` allowed to import `features/` or `components/`
 * (`noLegacy.test.ts`). The slice that rebuilds a screen deletes its body here
 * with the legacy view files it mounts.
 *
 * Each body does what its old route file did (read the URL, move the URL) with
 * `screenOf` / `hrefOf` in place of that route's own search parsing.
 */

import type { ComponentType } from "react";
import { BoardPage } from "../../../features/board/BoardPage";
import { DocsPage } from "../../../features/docs/DocsPage";
import { parseDocsSplat } from "../../../features/docs/docsModel";
import { FleetPage } from "../../../features/fleet/FleetPage";
import { FlowPage, type FlowSearch } from "../../../features/flow/FlowPage";
import { closeNodeSearch, useDockSide } from "../../../features/inspector/dock";
import {
	Inspector,
	InspectorDockLayout,
} from "../../../features/inspector/Inspector";
import { OpenRouterGlobalPage } from "../../../features/openrouter/OpenRouterGlobalPage";
import { RepoPage } from "../../../features/repo/RepoPage";
import { ResourcesPage } from "../../../features/resources/ResourcesPage";
import { RunPodGlobalPage } from "../../../features/runpod/RunPodGlobalPage";
import { EscalationsPanel } from "../../../features/sessions/SessionCard";
import { ProjectSettingsPage } from "../../../features/settings/ProjectSettingsPage";
import {
	parseSettingsTab,
	SettingsPage,
} from "../../../features/settings/SettingsPage";
import { RunPage } from "../../../features/transcript/RunPage";
import { TriggersPage } from "../../../features/triggers/TriggersPage";
import { useGo } from "../../../lib/nav";
import { nodeRef as ref, taskIdOf } from "../../../lib/nodeRef";
import { hrefOf, type Place, type Screen } from "../screen";
import type { ScaffoldSurface } from "./surfaces";

interface BodyProps {
	project: string;
	screen: Screen;
}

type Of<K extends Screen["kind"]> = Extract<Screen, { kind: K }>;

/** The page's own `go`: the scaffold-aware navigator, and the screen it is on. */
function useMove(project: string) {
	const go = useGo();
	return {
		/** Replace this screen's search (a filter or a tab is not a place to go back to). */
		set: (screen: Screen, replace = true) =>
			go(hrefOf(screen, project), { replace }),
	};
}

/**
 * What the room still needs from the old Home, and no more. The needs queue,
 * the live runs, the project headlines and "since you left" are gone (the
 * notes are on each desk and in the pile, the runs on the desks' now rows, the
 * story on each desk's since screen). Only the escalations stay: a session an
 * agent raised needs an owner's resolution, and nothing rebuilt shows it yet.
 * R2.1 builds the room's own page and deletes this body.
 */
function Home() {
	return (
		<div className="flex flex-col gap-4 p-3">
			<p style={{ color: "var(--mfw-fg-muted)" }}>
				Every desk has its own lead, and what needs you is on its desk and in
				the pile of notes. This page is being rebuilt.
			</p>
			<EscalationsPanel />
		</div>
	);
}

function Capacity({ screen }: { screen: Of<"capacity"> }) {
	if (screen.tab === "resources") return <ResourcesPage />;
	if (screen.tab === "runpod") return <RunPodGlobalPage />;
	if (screen.tab === "openrouter") return <OpenRouterGlobalPage />;
	return <FleetPage />;
}

function Settings({ screen }: { screen: Of<"settings"> }) {
	const go = useGo();
	return (
		<SettingsPage
			tab={parseSettingsTab(screen.tab)}
			onTabChange={(tab) =>
				go(hrefOf({ kind: "settings", tab }, null), { replace: true })
			}
		/>
	);
}

function Board({ project, screen }: BodyProps & { screen: Of<"board"> }) {
	const move = useMove(project);
	const side = useDockSide();
	const { node, tab, t, f, w, ...filters } = screen.search;
	const to = (search: Of<"board">["search"], replace = true) =>
		move.set({ kind: "board", search }, replace);
	return (
		<InspectorDockLayout
			side={side}
			inspector={
				node ? (
					<Inspector
						project={project}
						nodeRef={node}
						presentation="dock"
						tab={tab}
						at={t}
						onLive={() => to({ ...screen.search, t: undefined })}
						onTab={(next) => to({ ...screen.search, tab: next })}
						onClose={() => to(closeNodeSearch(screen.search), false)}
					/>
				) : null
			}
		>
			<BoardPage
				project={project}
				filters={filters}
				selectedTask={taskIdOf(node)}
				at={t}
				onLive={() => to({ ...screen.search, t: undefined })}
				onFilters={(next) => to({ ...next, node, tab, t, f, w }, false)}
			/>
		</InspectorDockLayout>
	);
}

function Timeline({ project, screen }: BodyProps & { screen: Of<"timeline"> }) {
	const move = useMove(project);
	const side = useDockSide();
	const search = screen.search;
	const to = (next: typeof search, replace = true) =>
		move.set({ kind: "timeline", search: next }, replace);
	return (
		<InspectorDockLayout
			side={side}
			inspector={
				search.node ? (
					<Inspector
						project={project}
						nodeRef={search.node}
						presentation="dock"
						tab={search.tab}
						at={search.t}
						onLive={() => to({ ...search, t: undefined })}
						onTab={(next) => to({ ...search, tab: next })}
						onClose={() => to(closeNodeSearch(search), false)}
						onSelectNode={(node) =>
							to({ ...search, node, tab: undefined }, false)
						}
					/>
				) : null
			}
		>
			<FlowPage
				project={project}
				search={search}
				onSearch={(patch: Partial<FlowSearch>) =>
					to({ ...search, ...patch }, !("node" in patch))
				}
			/>
		</InspectorDockLayout>
	);
}

function Task({ project, screen }: BodyProps & { screen: Of<"task"> }) {
	// The old task page redirected to the board to dock the inspector; the board is not rebuilt, so show the inspector as a page.
	return (
		<NodePage
			project={project}
			nodeRef={ref.task(screen.id)}
			tab={screen.tab}
			t={screen.t}
		/>
	);
}

function Run({ project, screen }: BodyProps & { screen: Of<"run"> }) {
	const move = useMove(project);
	return (
		<RunPage
			key={`${project}:${screen.id}`}
			project={project}
			runId={screen.id}
			query={screen.q ?? ""}
			entrySeq={screen.entry}
			onQueryChange={(next) => move.set({ ...screen, q: next || undefined })}
		/>
	);
}

/** The inspector as a page, for any node the old UI could open. The way back is the shell's breadcrumb. */
function NodePage({
	project,
	nodeRef,
	tab,
	t,
}: {
	project: string;
	nodeRef: string;
	tab?: string;
	t?: string;
}) {
	return (
		<div className="flex h-full min-h-0 flex-col">
			<Inspector
				key={`${project}:${nodeRef}`}
				project={project}
				nodeRef={nodeRef}
				presentation="page"
				tab={tab}
				at={t}
			/>
		</div>
	);
}

function Review({ project, screen }: BodyProps & { screen: Of<"review"> }) {
	return (
		<NodePage
			project={project}
			nodeRef={ref.task(screen.taskId)}
			tab="changes"
		/>
	);
}

function Compare({ project, screen }: BodyProps & { screen: Of<"compare"> }) {
	return <NodePage project={project} nodeRef={ref.group(screen.id)} />;
}

function Decision({ project, screen }: BodyProps & { screen: Of<"decision"> }) {
	return <NodePage project={project} nodeRef={ref.decision(screen.id)} />;
}

function Notebook({ project }: BodyProps) {
	return <NodePage project={project} nodeRef={ref.brain()} />;
}

function Node({ project, screen }: BodyProps & { screen: Of<"node"> }) {
	return <NodePage project={project} nodeRef={screen.ref} />;
}

function Docs({ project, screen }: BodyProps & { screen: Of<"docs"> }) {
	const at = parseDocsSplat(screen.splat);
	return (
		<DocsPage
			project={project}
			source={at.source}
			docKey={at.key}
			q={screen.q}
		/>
	);
}

function Repo({ project, screen }: BodyProps & { screen: Of<"repo"> }) {
	return (
		<RepoPage project={project} splat={screen.splat} search={screen.search} />
	);
}

function Triggers({ project, screen }: BodyProps & { screen: Of<"triggers"> }) {
	return <TriggersPage project={project} highlight={screen.highlight} />;
}

function DeskSettings({ project }: BodyProps) {
	return <ProjectSettingsPage project={project} />;
}

/** One body per scaffold surface; the type holds this table to `SCAFFOLD_SURFACES`. */
const BODIES: Record<
	ScaffoldSurface,
	ComponentType<{ project: string | null; screen: never }>
> = {
	home: Home,
	capacity: Capacity,
	settings: Settings,
	board: Board,
	timeline: Timeline,
	task: Task,
	run: Run,
	review: Review,
	compare: Compare,
	decision: Decision,
	notebook: Notebook,
	node: Node,
	docs: Docs,
	repo: Repo,
	triggers: Triggers,
	"desk-settings": DeskSettings,
} as never;

/** The old page for a place, as the screen's body. */
export default function ScaffoldBody({ place }: { place: Place }) {
	const kind = place.screen.kind as ScaffoldSurface;
	const Body = BODIES[kind] as ComponentType<{
		project: string | null;
		screen: Screen;
	}>;
	if (!Body) return null;
	return <Body project={place.project} screen={place.screen} />;
}
