import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
	type BoardConfig,
	BoardStore,
	type BoardStoreOptions,
	judgeBoardLinks,
	loadBoardConfig,
	pinBoardFolder,
} from "@mfw/board-core";
import type { ClaimConfig } from "./claim.ts";

/** mfw's own field-name choices for claim semantics — kept out of `claim.ts`
 * itself, which knows nothing about mfw's particular `board.yaml`. */
export const MFW_CLAIM_FIELDS: Omit<ClaimConfig, "root"> = {
	statusField: "status",
	dependsOnField: "depends_on",
	ownsField: "owns",
	doneStatus: "done",
	activeStatus: "in_progress",
};

export interface BoardLocation {
	/** Absolute path of the `board.yaml` that was found. */
	configPath: string;
	/** Directory containing it: the board folder, where locks/state live. */
	root: string;
	/** Named with `--config` or `MFW_BOARD`, not found by searching upward. */
	named: boolean;
}

export interface DiscoverOptions {
	/** Explicit path to a `board.yaml` (`--config`); beats `env` and the search. */
	configPath?: string;
	/** Environment to read `MFW_BOARD` from (default: `process.env`). */
	env?: Record<string, string | undefined>;
}

function located(configPath: string, named: boolean): BoardLocation {
	const abs = resolve(configPath);
	return { configPath: abs, root: dirname(abs), named };
}

/**
 * Finds the board gitignore-style: from `startDir` and each parent up to `/`,
 * look for `board.yaml` at the directory's root; the first directory with a
 * hit wins. `--config` beats `MFW_BOARD` beats the search. Returns null if
 * there is no board.
 */
export function discoverBoard(
	startDir: string = process.cwd(),
	opts: DiscoverOptions = {},
): BoardLocation | null {
	const explicit = opts.configPath ?? (opts.env ?? process.env).MFW_BOARD;
	if (explicit) {
		const loc = located(resolve(startDir, explicit), true);
		if (!existsSync(loc.configPath)) {
			const via = opts.configPath ? "--config" : "MFW_BOARD";
			throw new Error(`${via}: ${loc.configPath} does not exist`);
		}
		return loc;
	}
	let dir = resolve(startDir);
	for (;;) {
		const direct = join(dir, "board.yaml");
		if (existsSync(direct)) return located(direct, false);
		const parent = dirname(dir);
		if (parent === dir) return null;
		dir = parent;
	}
}

/** The board root found from `startDir` (see `discoverBoard`), or null. */
export function findMfwRoot(startDir: string): string | null {
	return discoverBoard(startDir)?.root ?? null;
}

export interface MfwProject {
	/** The board root: the directory `board.yaml` lives in. */
	root: string;
	/** Absolute path of the `board.yaml` in use. */
	configPath: string;
	config: BoardConfig;
	store: BoardStore;
	claim: ClaimConfig;
	/** The board was named with `--config` or `MFW_BOARD`. */
	named: boolean;
	/** Lets go of the folder: until then every use must find it where it was. */
	release: () => void;
}

export async function openMfwProject(
	startDir: string = process.cwd(),
	opts: DiscoverOptions & BoardStoreOptions = {},
): Promise<MfwProject> {
	const loc = discoverBoard(startDir, opts);
	if (!loc) {
		throw new Error(
			`no board found: looked for board.yaml in ${resolve(startDir)} and every parent up to / (override with --config <board.yaml> or MFW_BOARD)`,
		);
	}
	// A named folder may be reached through a link a repository carries, so it
	// is judged as the server judges its own, and then held to that place. A
	// board found by searching upward is reached from where you already are.
	const release = loc.named
		? pinBoardFolder(loc.root, await judgeBoardLinks(loc.root))
		: () => {};
	try {
		const config = await loadBoardConfig(loc.configPath);
		const store = new BoardStore(loc.root, config, {
			...(opts.overrideRules ? { overrideRules: opts.overrideRules } : {}),
			...(opts.onOverride ? { onOverride: opts.onOverride } : {}),
		});
		return {
			root: loc.root,
			configPath: loc.configPath,
			config,
			store,
			claim: { root: loc.root, ...MFW_CLAIM_FIELDS, boardConfig: config },
			named: loc.named,
			release,
		};
	} catch (e) {
		release();
		throw e;
	}
}
