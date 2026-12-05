import { statSync } from "node:fs";
import { resolve } from "node:path";
import { errorText, quoted, whereThereAs } from "@mfw/board-core";
import {
	boardKey,
	ownerRootsFile,
	readRootBook,
	writeRootBook,
} from "../owner-roots.ts";
import { CliError, type Command, UsageError } from "./types.ts";

/**
 * `roots`: the one command that says which folders outside its own repository a
 * board's checks may read on this computer.
 */
export const roots: Command = {
	name: "roots",
	usage: [
		"roots [set <name> <folder> | unset <name>]",
		"      (where this board's check roots are on this computer, for roots outside its repository;",
		"       kept in your own mfw home, per board and root name)",
	],
	async run(ctx, args) {
		const [verb, name, folder, ...extra] = args.rest;
		const { project } = ctx;
		const declared = project.config.roots ?? {};
		const wrong =
			extra.length > 0 ||
			(verb !== undefined && verb !== "set" && verb !== "unset") ||
			(verb === "set" && folder === undefined) ||
			(verb === "unset" && folder !== undefined) ||
			(verb !== undefined && name === undefined);
		if (wrong) throw new UsageError();
		let file: string;
		let boards: Awaited<ReturnType<typeof readRootBook>>;
		try {
			file = ownerRootsFile(ctx.env, project.root);
			boards = await readRootBook(file);
		} catch (e) {
			throw new CliError(e instanceof Error ? e.message : String(e), 3);
		}
		const key = boardKey(project);
		const mine = boards[key] ?? {};

		if (verb === undefined) {
			const names = Object.keys(declared);
			if (names.length === 0) ctx.out("this board declares no roots");
			for (const root of names) {
				const kept = mine[root];
				ctx.out(`${root}`);
				ctx.out(`  board.yaml says: ${quoted(declared[root] as string)}`);
				ctx.out(
					!kept
						? "  recorded by you: nothing"
						: kept.declared === declared[root]
							? `  recorded by you: ${quoted(kept.path)}`
							: `  recorded by you: ${quoted(kept.path)} (board.yaml has changed since, so it no longer counts)`,
				);
			}
			return;
		}

		const root = name as string;
		if (verb === "unset") {
			if (!mine[root])
				throw new CliError("nothing is recorded under that name", 1);
			delete mine[root];
			if (Object.keys(mine).length === 0) delete boards[key];
			await writeRootBook(file, boards);
			ctx.out(`removed what you recorded for root ${quoted(root)}`);
			return;
		}

		const says = declared[root];
		if (says === undefined) {
			throw new CliError(
				`board.yaml declares no such root (it declares: ${Object.keys(declared).join(", ") || "none"})`,
				2,
			);
		}
		const given = resolve(ctx.cwd, folder as string);
		// The real folder: a link that is changed later does not move the record.
		let real: string | null;
		try {
			real = whereThereAs(given, "check-root-path");
		} catch (e) {
			throw new CliError(errorText(e), 1);
		}
		if (real === null || !statSync(real).isDirectory()) {
			throw new CliError(`that is not a folder: ${quoted(given)}`, 1);
		}
		boards[key] = { ...mine, [root]: { path: real, declared: says } };
		await writeRootBook(file, boards);
		ctx.out(`recorded: this board's check root ${quoted(root)} is read from`);
		ctx.out(`  ${quoted(real)}`);
		ctx.out(`kept in ${quoted(file)}`);
	},
};
