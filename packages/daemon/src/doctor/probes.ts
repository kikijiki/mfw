import type { DaemonConfig, StoredProjectConfig } from "../config.ts";
import type { HostReaders } from "../containment/host-caps.ts";
import type { KeptClones } from "../run-workspace/clone-record.ts";

/**
 * Everything the doctor may look at. The checks are pure over this interface,
 * so each runs against a fixture host; `live-probes.ts` is the real one and
 * holds the read-only guarantees.
 */

export interface PathStat {
	kind: "file" | "dir" | "other";
	mode: number;
	uid: number;
}

export interface ToolLookup {
	/** On a PATH entry an agent cannot write. Only this path is ever executed. */
	path: string | null;
	/** `path` with symlinks resolved, when it differs. */
	realPath?: string;
	/** Found only somewhere an agent could have planted it. Never executed. */
	untrustedPath?: string;
}

/** Counts and names only: the doctor never reads the secrets themselves. */
export type AuthFacts =
	| { state: "absent" }
	| { state: "unreadable"; reason: string }
	| {
			state: "ready";
			owner: boolean;
			passwordSet: boolean;
			liveTokens: number;
			pendingSetup: boolean;
	  };

export type BuildFacts =
	| { kind: "source" }
	| {
			kind: "build";
			/** Why the host script manifest does not verify, or null. */
			hostScripts: string | null;
			/** Why the migration manifest does not verify, or null. */
			migrations: string | null;
	  }
	| {
			kind: "compiled";
			/** Why the embedded migrations do not verify, or null. */
			migrations: string | null;
			/** Why the install does not verify, null when it does, "none" for a standalone executable. */
			install: string | null | "none";
			prefix: string;
			/** Why agents could change the install, or null. */
			trust: string | null;
			/** The owner set `acknowledgeUntrustedInstall` to this prefix. */
			acknowledged: boolean;
	  };

export interface FileList {
	count: number;
	/** The first few names, for the report. */
	sample: string[];
	truncated: boolean;
}

export interface TriggerFacts {
	armedCurrent: number;
	/** Armed, but the definition or a pinned file changed since. */
	drifted: string[];
	quarantined: string[];
	unarmed: number;
	/** The arming store could not be read. */
	error?: string;
}

export interface ProjectFacts {
	rootExists: boolean;
	isGit: boolean;
	/**
	 * The dev environment at the integration branch, read-only: the trust
	 * store and the repository's objects, nothing evaluated. Null when the
	 * repository cannot be read.
	 */
	devEnv: {
		state: "none" | "ready" | "refused";
		/** For a refusal, its code (`containment/dev-env-resolve.ts`). */
		code?: string;
		detail: string;
		fix?: string;
	} | null;
	/** Why host git refuses this repository, or null. */
	gitConfigRefusal: string | null;
	remotes: { name: string; url: string }[];
	/** Not ignored and not tracked; null when git could not answer. */
	untracked: FileList | null;
	/** Ignored files under `.mfw`, which no clone or push carries. */
	ignoredState: FileList | null;
	boardPush: "with-code" | "board-repo" | "untracked" | null;
	triggers: TriggerFacts;
}

/** One fleet CLI's agent config, from metadata alone. */
export interface FleetFacts {
	cli: string;
	login:
		| { state: "ready"; inUse?: string }
		| { state: string; detail: string; fix: string };
	/** Claude's version, asked only when there is a pinned login to protect. */
	claudeVersion?: { version: string | null };
	/** A stored login a run could swap, with no account pinned to stop it. */
	unpinned?: boolean;
	/** Why new agents of this CLI are blocked, or null. */
	blocked: string | null;
	/** Paths a CLI wrote that its layout does not know. */
	unknown: string[];
}

export interface DoctorProbes {
	/** Optional: absent means the checks are skipped. */
	fleet?: () => Promise<FleetFacts[]>;
	env: Record<string, string | undefined>;
	home: string;
	uid: number;
	bunVersion: string;
	host: HostReaders;
	tool(name: string): Promise<ToolLookup>;
	/** The parsed version from a trusted binary. Raw output never leaves the probe. */
	toolVersion(
		path: string,
		args?: string | readonly string[],
	): Promise<string | undefined>;
	stat(path: string): Promise<PathStat | null>;
	config(): Promise<
		{ ok: true; config: DaemonConfig } | { ok: false; error: string }
	>;
	auth(): Promise<AuthFacts>;
	build(): Promise<BuildFacts>;
	/** The run clones kept because they hold work their project does not. */
	keptClones(): Promise<KeptClones>;
	/** The server's own exposure policy. Absent means the check is skipped. */
	exposure?: (env: Record<string, string | undefined>) => {
		problem: string | null;
		warnings: string[];
	};
	project(entry: StoredProjectConfig): Promise<ProjectFacts>;
}
