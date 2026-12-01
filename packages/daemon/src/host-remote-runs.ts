import {
	podRemoveCommand,
	type RemoteRunNote,
	sshStopCommand,
} from "./host-notes.ts";
import type { HostService } from "./host-service.ts";
import type { ResourceLease } from "./resources/types.ts";
import type { RunEngine } from "./run-engine.ts";
import {
	endedUnconfirmed,
	type RunRegistry,
	type RunRow,
} from "./run-registry.ts";
import { hostWorkdir, isRunWorkspaceOnHost } from "./ssh-execution-target.ts";

const SSH_REF = /^ssh\.([a-z0-9][a-z0-9_-]{0,62})\.([a-f0-9]{32})$/;

interface Sources {
	registry: RunRegistry;
	engine: Pick<RunEngine, "outOfReach">;
	/** This project's binding (`projectRef`). */
	ref: string;
	/** Every lease the host recorded for a run id or remote run reference. */
	leasesNaming: (input: {
		runId: string;
		remote?: string;
	}) => Promise<ResourceLease[]>;
	/** Whom the RunPod account recorded a lease for. */
	podLease: (leaseRef: string) => Promise<{
		projectId: string;
		runId: string;
		podId: string | null;
	} | null>;
	hosts?: HostService;
	/** The run the host's record gives the Codex login to, while it keeps it from others. */
	codexRunId?: () => string | null;
}

type Where = Pick<RemoteRunNote, "where" | "command" | "claimed" | "deletes">;

/**
 * Where a run's remote machine is and how its owner stops it. The run row is
 * the project's database speaking: a command is built only from what the HOST
 * recorded for THIS binding, and none while any other binding has a record of
 * the same run, Pod or folder.
 */
async function whereIs(run: RunRow, sources: Sources): Promise<Where> {
	// A process on this machine that is another folder's: mfw names no way to stop it.
	if (run.executionTarget === "local")
		return {
			where: "this machine, in another folder than this repository",
			command: null,
		};
	return run.executionTarget === "runpod"
		? runpodWhere(run, sources)
		: sshWhere(run, sources);
}

async function runpodWhere(run: RunRow, sources: Sources): Promise<Where> {
	const lease = run.targetLeaseRef
		? await sources.podLease(run.targetLeaseRef).catch(() => null)
		: null;
	if (
		lease &&
		lease.projectId === sources.ref &&
		lease.runId === run.id &&
		lease.podId
	)
		return {
			where: `RunPod Pod ${lease.podId}`,
			command: podRemoveCommand(lease.podId),
			deletes: true,
		};
	return {
		where:
			"a RunPod Pod this machine does not record as made by this project and repository: look in the RunPod console",
		command: null,
		claimed: `lease ${run.targetLeaseRef ?? "none"}`,
	};
}

async function sshWhere(run: RunRow, sources: Sources): Promise<Where> {
	const claimed = [run.targetLeaseRef, run.targetExecutionPath]
		.filter(Boolean)
		.join(", ");
	const unknown: Where = {
		where:
			"an SSH host: this machine has no record of its own that ties this run to this project and repository, so look on your hosts before stopping anything",
		command: null,
		...(claimed ? { claimed } : {}),
	};
	const named = await sources.leasesNaming({ runId: run.id });
	const remote = named.find((l) => l.projectId === sources.ref && l.run?.remote)
		?.run?.remote;
	const match = remote ? SSH_REF.exec(remote) : null;
	if (!remote || !match) return unknown;
	const [, hostId = "", marker = ""] = match;
	const everyone = await sources.leasesNaming({ runId: run.id, remote });
	if (everyone.some((l) => l.projectId !== sources.ref))
		return {
			where: `SSH host ${hostId}: another project this machine knows also has a record of this run, so mfw names no command`,
			command: null,
		};
	const host = await sources.hosts?.registry.get(hostId).catch(() => null);
	if (!host)
		return {
			where: `SSH host ${hostId} (not in this machine's host list)`,
			command: null,
		};
	let directory: string;
	try {
		directory = `${hostWorkdir(host.config, host.observed)}/${marker}`;
	} catch {
		return {
			where: `SSH host ${hostId} (its run folder is not known: probe it)`,
			command: null,
		};
	}
	const workspace = `${directory}/workspace`;
	const exact =
		isRunWorkspaceOnHost(workspace, marker) &&
		run.targetExecutionPath === workspace;
	return {
		where: `SSH host ${hostId}, directory ${directory}`,
		command: exact ? sshStopCommand(host.config, directory) : null,
	};
}

/** This project's runs mfw does not act on because they are not its own, for its inbox. */
export async function remoteRunNotes(
	sources: Sources,
): Promise<RemoteRunNote[]> {
	const live = await sources.registry.list({
		states: ["starting", "running", "ended", "finalizing"],
	});
	const notes: RemoteRunNote[] = [];
	for (const run of live) {
		if (run.kind === "brain") continue;
		const unconfirmed = endedUnconfirmed(run);
		// In any state that is not over: supervision cannot finalize it either.
		const unreachable =
			!unconfirmed &&
			!run.targetAbsenceConfirmedAt &&
			(await sources.engine.outOfReach(run));
		if (!unconfirmed && !unreachable) continue;
		// A copy's row carries the original's run id: only this binding's own
		// row says the login's run is the one held here.
		const hasLogin =
			run.targetProjectId === sources.ref && sources.codexRunId?.() === run.id;
		notes.push({
			runId: run.id,
			state: unconfirmed ? "unconfirmed" : "unreachable",
			...(run.executionTarget === "local" ? { local: true as const } : {}),
			...(hasLogin ? { codexLogin: true as const } : {}),
			...(await whereIs(run, sources)),
		});
	}
	return notes;
}
