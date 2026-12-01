/**
 * Throwaway repositories whose own config makes git fetch while it only reads:
 * each claims to be a partial clone with an object missing, and names a program
 * for the fetch to run. The program only makes a marker file. Only somebody who
 * writes `.git/config` can do this (a copy, an unpacked archive, an agent's
 * clone); a clone or a pull does not bring a config.
 */

import { existsSync } from "node:fs";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { temp } from "./outside.ts";

/** No identity or setting of this machine's, and none of mfw's quiet settings. */
function plainEnv(): Record<string, string> {
	const env: Record<string, string> = {
		PATH: process.env.PATH ?? "",
		HOME: "/nonexistent",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_TERMINAL_PROMPT: "0",
		GIT_AUTHOR_NAME: "t",
		GIT_AUTHOR_EMAIL: "t@example.invalid",
		GIT_COMMITTER_NAME: "t",
		GIT_COMMITTER_EMAIL: "t@example.invalid",
	};
	return env;
}

export function plainGit(
	cwd: string,
	...args: string[]
): { code: number; out: string; err: string } {
	const r = Bun.spawnSync(["git", ...args], { cwd, env: plainEnv() });
	return {
		code: r.exitCode,
		out: r.stdout.toString().trim(),
		err: r.stderr.toString(),
	};
}

function must(cwd: string, ...args: string[]): string {
	const r = plainGit(cwd, ...args);
	if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.err}`);
	return r.out;
}

export async function repository(
	dir: string,
	files: Record<string, string>,
): Promise<string> {
	await mkdir(dir, { recursive: true });
	must(dir, "init", "-q", "-b", "main", ".");
	for (const [name, text] of Object.entries(files)) {
		await mkdir(dirname(join(dir, name)), { recursive: true });
		await writeFile(join(dir, name), text);
	}
	must(dir, "add", "-A");
	must(dir, "commit", "-qm", "init");
	return dir;
}

/** A program that records that it ran, and fails, so git gets nothing from it. */
export async function plantedProgram(): Promise<{
	path: string;
	ran: () => boolean;
	forget: () => Promise<void>;
}> {
	const base = await temp("mfw-planted-");
	const mark = join(base, "RAN");
	const path = join(base, "planted.sh");
	await writeFile(path, `#!/bin/sh\n: > '${mark}'\nexit 1\n`);
	await chmod(path, 0o755);
	return {
		path,
		ran: () => existsSync(mark),
		forget: () => rm(mark, { force: true }),
	};
}

/** Set a key in `repo`'s own config, and only there. */
export function setConfig(repo: string, key: string, value: string): void {
	// Never another repository's config: `repo` must be its own.
	if (must(repo, "rev-parse", "--git-common-dir") !== ".git") {
		throw new Error(`${repo} is not a throwaway repository of its own`);
	}
	must(repo, "config", "--local", key, value);
}

/** The ways a config can name a program for a fetch to run. */
export const FETCH_ROUTES = {
	"the remote's upload-pack program": (repo: string, program: string) => ({
		"remote.origin.url": repo,
		"remote.origin.uploadpack": program,
	}),
	"an ssh command": (_repo: string, program: string) => ({
		"remote.origin.url": "ssh://nowhere.invalid/repo",
		"core.sshCommand": program,
	}),
	"a command written as a url": (_repo: string, program: string) => ({
		"remote.origin.url": `ext::${program}`,
		"protocol.ext.allow": "always",
	}),
	"a proxy command for git://": (_repo: string, program: string) => ({
		"remote.origin.url": "git://nowhere.invalid/repo",
		"core.gitProxy": program,
	}),
} as const;

export type FetchRoute = keyof typeof FETCH_ROUTES;

/** Make `repo` claim to be a partial clone that fetches by `route`. */
export function claimPartialClone(
	repo: string,
	program: string,
	route: FetchRoute,
): void {
	setConfig(repo, "core.repositoryformatversion", "1");
	setConfig(repo, "extensions.partialclone", "origin");
	setConfig(repo, "remote.origin.promisor", "true");
	for (const [key, value] of Object.entries(
		FETCH_ROUTES[route](repo, program),
	)) {
		setConfig(repo, key, value);
	}
}

/**
 * Other settings that name a program, set beside the fetch route, so that "ran
 * nothing" covers them too. Only `core.fsmonitor` is known to run in a listing
 * (`scan-git.test.ts` proves it); the controls here turn it off, so they show
 * the fetch.
 */
export function nameMorePrograms(repo: string, program: string): void {
	for (const key of [
		"core.fsmonitor",
		"core.alternateRefsCommand",
		"core.askPass",
		"core.editor",
		"core.pager",
		"pager.ls-files",
		"credential.helper",
		"gpg.program",
		"diff.external",
		"diff.x.textconv",
		"filter.x.clean",
		"filter.x.smudge",
		"filter.x.process",
		"hook.x.command",
	]) {
		setConfig(repo, key, program);
	}
	for (const event of ["post-index-change", "reference-transaction"]) {
		must(repo, "config", "--local", "--add", "hook.x.event", event);
	}
}

/** An ignore file git must read from an object that is not there. */
export function missingIgnoreFile(repo: string): void {
	must(
		repo,
		"update-index",
		"--add",
		"--cacheinfo",
		`100644,${"12345678".repeat(5)},.gitignore`,
	);
	must(repo, "update-index", "--skip-worktree", ".gitignore");
}

/** A sparse index whose folded folder's tree is not there. */
export async function missingFoldedTree(repo: string): Promise<void> {
	must(repo, "sparse-checkout", "init", "--cone", "--sparse-index");
	must(repo, "sparse-checkout", "set", "kept");
	const tree = must(repo, "rev-parse", "HEAD:folded");
	await rm(join(repo, ".git", "objects", tree.slice(0, 2), tree.slice(2)));
}
