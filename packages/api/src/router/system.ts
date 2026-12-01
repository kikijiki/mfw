import { mkdir, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { ModelId } from "@mfw/core/model-id";
import { inspectBoardFolder } from "@mfw/daemon/board-inspect";
import { BOARD_TEMPLATES } from "@mfw/daemon/board-templates";
import {
	dispatchStatusAll,
	setDispatching,
	setGlobalDispatching,
} from "@mfw/daemon/dispatch";
import { buildDigest } from "@mfw/daemon/history";
import { closeCardCommands } from "@mfw/daemon/lead-commands";
import { z } from "zod";
import {
	checkedProjectName,
	freeProjectName,
	nameFromFolder,
} from "../project-name.ts";
import {
	createTRPCRouter,
	projectProcedure,
	publicProcedure,
} from "../trpc.ts";

async function isRepositoryRoot(path: string): Promise<boolean> {
	return stat(join(path, ".git"))
		.then((entry) => entry.isDirectory() || entry.isFile())
		.catch(() => false);
}

/**
 * Lists one directory for the repository picker. Runs on the daemon because
 * browsers never reveal absolute paths and the daemon may be on another machine.
 */
async function listProjectDirectory(
	requested: string | undefined,
	attachedRoots: Set<string>,
) {
	const path = await realpath(resolve(requested?.trim() || homedir()));
	const info = await stat(path);
	if (!info.isDirectory()) throw new Error(`${path} is not a directory`);

	const children = await readdir(path, { withFileTypes: true });
	const directories = (
		await Promise.all(
			children
				.filter((entry) => entry.name !== ".git")
				.map(async (entry) => {
					const child = join(path, entry.name);
					const isDirectory = entry.isDirectory()
						? true
						: entry.isSymbolicLink()
							? await stat(child)
									.then((value) => value.isDirectory())
									.catch(() => false)
							: false;
					if (!isDirectory) return null;
					const resolved = await realpath(child).catch(() => child);
					return {
						name: entry.name,
						path: resolved,
						isRepository: await isRepositoryRoot(resolved),
						attached: attachedRoots.has(resolved),
					};
				}),
		)
	).filter((entry): entry is NonNullable<typeof entry> => entry !== null);

	directories.sort(
		(a, b) =>
			Number(b.isRepository) - Number(a.isRepository) ||
			a.name.localeCompare(b.name),
	);

	return {
		path,
		name: basename(path),
		parent: dirname(path) === path ? null : dirname(path),
		isRepository: await isRepositoryRoot(path),
		attached: attachedRoots.has(path),
		directories,
	};
}

/** Health, metrics, scheduler control, and the HISTORY digest. */
export const systemRouter = createTRPCRouter({
	/**
	 * The read-only doctor, on the server's own environment. It runs no agent CLI:
	 * opening a settings page should not start other programs.
	 */
	doctor: publicProcedure
		.input(z.object({ redact: z.boolean().optional() }).optional())
		.query(async ({ ctx, input }) => {
			const [
				{ liveDoctorProbes },
				{ redactContextFor, runDoctor },
				{ redactReport },
			] = await Promise.all([
				import("@mfw/daemon/doctor/live-probes"),
				import("@mfw/daemon/doctor/run"),
				import("@mfw/daemon/doctor/report"),
			]);
			const probes = liveDoctorProbes({
				env: process.env,
				home: ctx.orchestrator.mfwHome,
				...(ctx.exposurePolicy ? { exposure: ctx.exposurePolicy } : {}),
			});
			const redact = input?.redact === true;
			const report = await runDoctor(probes, { omitFileNames: redact });
			return redact
				? redactReport(report, await redactContextFor(probes))
				: report;
		}),

	/** Real liveness, not a config echo: loop staleness, queue depth, counts. */
	health: publicProcedure.query(async ({ ctx }) => {
		const projects = [];
		for (const svc of ctx.orchestrator.list()) {
			projects.push({ project: svc.name, ...(await svc.health.snapshot()) });
		}
		return {
			bootId: ctx.orchestrator.bootId,
			startedAt: ctx.orchestrator.startedAt,
			projects,
		};
	}),

	metrics: projectProcedure
		.input(z.object({ windowMs: z.number().int().positive().optional() }))
		.query(({ ctx, input }) => ctx.svc.health.metrics(input.windowMs)),

	/** One call answers "why is this task here" (runs + decisions + events). */
	taskTrace: projectProcedure
		.input(z.object({ taskId: z.string() }))
		.query(({ ctx, input }) => ctx.svc.health.taskTrace(input.taskId)),

	/** Dispatch control. `status` is the truthful read; `set` is the play/stop button and moves both switches (see `@mfw/daemon/dispatch`). */
	scheduler: createTRPCRouter({
		status: projectProcedure.query(({ ctx }) => ctx.svc.scheduler.status()),
		set: projectProcedure
			.input(
				z.object({
					enabled: z.boolean(),
					reason: z.string().min(1).optional(),
				}),
			)
			.mutation(({ ctx, input }) =>
				setDispatching(ctx.svc, input.enabled, input.reason),
			),
		/** Every project's switch, the tri-state summary and the master switch. */
		all: publicProcedure.query(({ ctx }) =>
			dispatchStatusAll(
				ctx.orchestrator.list(),
				ctx.orchestrator.globalDispatch.paused() === null,
			),
		),
		/**
		 * Master stop: one machine-wide switch, ANDed with each project's own.
		 * Deliberately not a fan-out, so projects keep their own setting while it is off.
		 */
		setGlobal: publicProcedure
			.input(
				z.object({
					enabled: z.boolean(),
					reason: z.string().min(1).optional(),
				}),
			)
			.mutation(async ({ ctx, input }) => {
				await setGlobalDispatching(
					ctx.orchestrator.globalDispatch,
					input.enabled,
					input.reason,
				);
				return dispatchStatusAll(
					ctx.orchestrator.list(),
					ctx.orchestrator.globalDispatch.paused() === null,
				);
			}),
		/** Wakes the scheduler loop. */
		kick: projectProcedure.mutation(({ ctx }) => {
			ctx.svc.scheduler.wake();
			return { ok: true };
		}),
		hold: projectProcedure
			.input(z.object({ untilMs: z.number().int(), reason: z.string() }))
			.mutation(async ({ ctx, input }) => {
				await ctx.svc.scheduler.hold(input.untilMs, input.reason);
				return ctx.svc.scheduler.status();
			}),
	}),

	/** "While you were away": the audit stream folded into readable prose, across projects. */
	digest: publicProcedure
		.input(z.object({ sinceSeq: z.record(z.string(), z.number()).default({}) }))
		.query(async ({ ctx, input }) => {
			const digests = [];
			for (const svc of ctx.orchestrator.list()) {
				const since = input.sinceSeq[svc.name] ?? 0;
				const events = await svc.events.since(since, 2000);
				// Current board state, so present-tense claims come from it rather than a replay.
				const board = new Map(
					(await svc.tasks.list()).map((t) => [t.id, t.status as string]),
				);
				digests.push(
					buildDigest(svc.name, since, events, (id) => board.get(id), {
						branch: svc.integrationBranch,
						now: Date.now(),
					}),
				);
			}
			return {
				digests,
				needsAttention: digests.some((d) => d.needsAttention),
			};
		}),

	/** A query, not a `projects` sub-router: a tRPC path cannot be both a procedure and a router. */
	projects: publicProcedure.query(({ ctx }) =>
		Promise.all(
			ctx.orchestrator.list().map(async (s) => {
				// Display options live on the config entry; an unreadable one just draws the default.
				const view = await s.settings.get().catch(() => null);
				return {
					name: s.name,
					root: s.root,
					integrationBranch: s.integrationBranch,
					icon: view?.values.icon ?? null,
					color: view?.values.color ?? null,
				};
			}),
		),
	),

	/**
	 * Projects that did not open, and every path mfw is leaving alone in the
	 * open ones: mfw's sentences, with what a repository chose only as quotes.
	 */
	notices: publicProcedure.query(({ ctx }) => ctx.orchestrator.notices()),

	/** Configured desks not attached because of the identity their folder states, and which other folder states it. */
	refusedDesks: publicProcedure.query(({ ctx }) =>
		ctx.orchestrator.refusedIdentities(),
	),

	/** A daemon-side folder browser used by the sidebar's project picker. */
	projectDirectory: publicProcedure
		.input(z.object({ path: z.string().optional() }))
		.query(async ({ ctx, input }) => {
			const attachedRoots = await Promise.all(
				ctx.orchestrator
					.list()
					.map((project) => realpath(project.root).catch(() => project.root)),
			);
			return listProjectDirectory(input.path, new Set(attachedRoots));
		}),

	/**
	 * Read-only: does this folder hold a board, and what is in it — so the
	 * add-project dialog can say "existing board found" before attaching.
	 * The path is resolved exactly like `projectDirectory`'s, and nothing is
	 * written to the inspected folder.
	 */
	inspectBoardFolder: publicProcedure
		.input(z.object({ path: z.string().min(1) }))
		.query(async ({ input }) => {
			const path = await realpath(resolve(input.path.trim() || homedir()));
			const info = await stat(path);
			if (!info.isDirectory()) throw new Error(`${path} is not a directory`);
			return inspectBoardFolder(path);
		}),

	/**
	 * The board templates a new project can pick when it needs a board.yaml.
	 * Picker metadata only: the rendered yaml stays daemon-side.
	 */
	boardTemplates: publicProcedure.query(() =>
		BOARD_TEMPLATES.map(({ id, title, description, statuses }) => ({
			id,
			title,
			description,
			statuses,
		})),
	),

	/** Attach a repository. The path must be a git repo root, validated before anything is persisted. */
	addProject: publicProcedure
		.input(
			z.object({
				/** Checked in the mutation (`project-name.ts`), whose refusals are sentences. */
				name: z.string().optional(),
				root: z.string().min(1),
				boardRoot: z.string().min(1).optional(),
				/** A BOARD_TEMPLATES id, used only when the board folder has no board.yaml. */
				template: z.string().min(1).optional(),
				/** Create `boardRoot` (one level, parent must exist) when it is missing. */
				createBoardFolder: z.boolean().optional(),
				integrationBranch: z.string().min(1).optional(),
				/** Display options (`project-appearance.ts`); refused when unknown. */
				icon: z.string().min(1).max(32).optional(),
				color: z.string().min(1).max(16).optional(),
				model: ModelId.optional(),
				schedulerAutostart: z.boolean().optional(),
				assistance: z
					.object({
						changeReview: z.enum(["off", "assisted", "human"]),
					})
					.optional(),
				maxConcurrent: z.number().int().positive().max(64).optional(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const names = new Set(
				ctx.orchestrator.list().map((project) => project.name),
			);
			const name = freeProjectName(
				input.name === undefined
					? nameFromFolder(basename(resolve(input.root)))
					: checkedProjectName(input.name),
				names,
			);
			const { createBoardFolder, ...attach } = input;
			if (createBoardFolder && attach.boardRoot) {
				const target = resolve(attach.boardRoot);
				if (!(await stat(target).catch(() => null))) {
					const parent = await stat(dirname(target)).catch(() => null);
					if (!parent?.isDirectory()) {
						throw new Error(
							`cannot create ${target}: ${dirname(target)} does not exist`,
						);
					}
					await mkdir(target);
				}
			}
			const svc = await ctx.orchestrator.attach({ ...attach, name });
			// Adding a project is the owner standing behind the checks it starts
			// with: the baseline an automatic approval is judged against.
			if (ctx.principal?.kind === "owner") {
				await svc.mergeQueue.ownerAcceptsProjectChecks();
				// Its cards' commands were not shown, so none of them is approved.
				await closeCardCommands(svc.handle, null, Date.now());
			}
			return {
				name: svc.name,
				root: svc.root,
				integrationBranch: svc.integrationBranch,
			};
		}),

	/**
	 * Detach a project: stops its loops, closes its database, releases its lock
	 * and drops it from config.json. Repo code and `.mfw` data are kept; shutdown
	 * may first commit a pending board change.
	 */
	removeProject: publicProcedure
		// Zod strips retired fields (e.g. the old deleteMfwData) sent by stale browser tabs.
		.input(z.object({ name: z.string().min(1) }))
		.mutation(({ ctx, input }) => ctx.orchestrator.detach(input.name)),
});
